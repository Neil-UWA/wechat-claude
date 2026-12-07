// Multi-node: one wechat-claude daemon per machine, each logged in to its own
// WeChat, working as one.
//
// - Discovery: nodes on the same LAN find each other by signed UDP broadcasts
//   (node-discovery.ts); nodes elsewhere are added by address (`/node add`).
//   Either way a node is only trusted after it answers a signed hello.
// - Control: `/node <n>` makes every later message of that WeChat user go to
//   node n, which handles it exactly as if it had come from its own WeChat —
//   commands, plain messages, /run. `/node local` comes back.
// - Replies: the handling node sends to the user's remote address
//   (remote-user.ts), which relays back here; this node sends it on, tagged
//   with the node that answered. A node that accepts no incoming connections
//   still gets its replies: it keeps a long poll open to every peer, which
//   hands over what it could not deliver (node-spool.ts).
//
// The daemon owns one NodeService. Everything it needs from the daemon comes
// in through NodeServiceDeps, so tests can run several nodes in one process.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PendingMessage, SentChunk } from "./types.js";
import { type Lang, formatAgo, getLang, t } from "./i18n.js";
import type { NodeConfig } from "./node-config.js";
import { type Peer, type PeerSource, NodeRegistry, isOnline } from "./node-registry.js";
import {
  type Attachment,
  type ForwardPayload,
  type NodeInfo,
  type NodeServer,
  type PollPayload,
  type PollResult,
  type SendPayload,
  type SendResult,
  type NodePath,
  MAX_FILE_BYTES,
  isRemovedError,
  NodeCallError,
  callNode,
  startNodeServer,
} from "./node-transport.js";
import { type Candidate, type Target, NodeDiscovery } from "./node-discovery.js";
import { encodeRemoteUser, isRemoteUser } from "./remote-user.js";
import { type RelayContent, relaySend } from "./node-relay.js";
import { type SpoolOutcome, complete, pending } from "./node-spool.js";
import { NODE_SPOOL_DIR } from "./paths.js";

export const HEARTBEAT_MS = 30_000;
const POLL_WAIT_MS = 20_000;
const POLL_RETRY_MS = 30_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

export type NodeServiceDeps = {
  config: NodeConfig;
  registry: NodeRegistry;
  // Handle a message on this node, as the daemon does one from WeChat.
  routeLocal(msg: PendingMessage): void | Promise<void>;
  // This node's own WeChat.
  sendText(userId: string, text: string): Promise<SentChunk[]>;
  sendImage(userId: string, filePath: string, caption?: string): Promise<string[]>;
  // Where files that came with a forwarded message are saved.
  mediaDir: string;
  // Replies waiting for nodes that cannot be called; default NODE_SPOOL_DIR.
  spoolDir?: string;
  spoolWaitMs?: number;
  log?(s: string): void;
  lang?(): Lang;
  version?: string;
  // Tests: listen on loopback (else config.bindHost), and announce to chosen
  // ports.
  listenHost?: string;
  discoveryTargets?(): Target[];
  heartbeatMs?: number;
  pollRetryMs?: number;
};

// ---------------------------------------------------------------------------
// /node commands
// ---------------------------------------------------------------------------

export type NodeCommand =
  | { kind: "list" }
  | { kind: "help" }
  | { kind: "local" }
  | { kind: "add"; addr: string | undefined }
  | { kind: "remove"; selector: string | undefined }
  | { kind: "use"; selector: string };

const LOCAL_WORDS = new Set(["local", "off", "self", "0", "本机", "取消", "退出"]);

export function parseNodeCommand(text: string): NodeCommand | undefined {
  const m = /^\/nodes?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return undefined;
  const args = (m[1] ?? "").trim().split(/\s+/).filter(Boolean);
  const [first, second] = args;
  if (first === undefined || first === "ls" || first === "list" || first === "列表") {
    return { kind: "list" };
  }
  const word = first.toLowerCase();
  if (word === "help" || word === "帮助" || word === "?") return { kind: "help" };
  if (LOCAL_WORDS.has(word)) return { kind: "local" };
  if (word === "add" || word === "添加") return { kind: "add", addr: second };
  if (word === "rm" || word === "remove" || word === "del" || word === "删除") {
    return { kind: "remove", selector: second };
  }
  return { kind: "use", selector: first };
}

export function isNodeCommand(text: string): boolean {
  return parseNodeCommand(text) !== undefined;
}

// "host", "host:port", "[v6]:port", "v6" -> host and port.
export function parseNodeAddress(
  addr: string,
  defaultPort: number
): { host: string; port: number } | undefined {
  const s = addr.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (s === "") return undefined;
  let host: string;
  let portText: string | undefined;
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (v6) {
    host = v6[1] ?? "";
    portText = v6[2];
  } else if ((s.match(/:/g) ?? []).length > 1) {
    host = s; // bare IPv6
  } else {
    const [h, p] = s.split(":");
    host = h ?? "";
    portText = p;
  }
  if (!/^[A-Za-z0-9.:_-]+$/.test(host)) return undefined;
  const port = portText === undefined ? defaultPort : Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return undefined;
  return { host, port };
}

function describeError(err: unknown): string {
  if (err instanceof NodeCallError) return err.message;
  return err instanceof Error ? err.message : String(err);
}

function peerAddr(p: { host: string; port: number }): string {
  const host = p.host.includes(":") ? `[${p.host}]` : p.host;
  return `${host}:${p.port}`;
}

// ---------------------------------------------------------------------------

export class NodeService {
  private server: NodeServer | undefined;
  private discovery: NodeDiscovery | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private verifying = new Map<string, Promise<Peer | undefined>>();
  private pollers = new Map<string, AbortController>();
  private running = false;
  private readonly registry: NodeRegistry;

  constructor(private readonly deps: NodeServiceDeps) {
    this.registry = deps.registry;
  }

  private log(s: string): void {
    this.deps.log?.(s);
  }

  private m(): ReturnType<typeof t> {
    return t(this.deps.lang?.() ?? getLang());
  }

  get id(): string {
    return this.registry.selfId();
  }

  get name(): string {
    return this.deps.config.name;
  }

  get port(): number {
    return this.server?.port ?? this.deps.config.port;
  }

  get discoveryPort(): number | undefined {
    return this.discovery?.port;
  }

  info(): NodeInfo {
    return {
      id: this.id,
      name: this.name,
      port: this.port,
      host: this.deps.config.advertiseHost,
      version: this.deps.version,
    };
  }

  async start(): Promise<void> {
    const { config } = this.deps;
    this.server = await startNodeServer({
      secret: config.secret,
      selfId: this.id,
      port: config.port,
      host: this.deps.listenHost ?? config.bindHost,
      log: (s) => this.log(s),
      handlers: {
        hello: (info, remoteAddress) => this.onHello(info, remoteAddress),
        message: (payload) => this.onMessage(payload),
        send: (payload) => this.onSend(payload),
        poll: (payload, from, gone) => this.onPoll(payload, from, gone),
        bye: (from) => this.onBye(from),
        refuses: (from) => this.registry.isRemoved(from),
      },
    });
    this.log(`Node "${this.name}" (${this.id}) listening on port ${this.server.port}`);

    if (config.discovery) {
      this.discovery = new NodeDiscovery({
        secret: config.secret,
        listenPort: config.discoveryPort,
        self: () => ({ id: this.id, name: this.name, port: this.port }),
        targets: this.deps.discoveryTargets,
        onCandidate: (c) => void this.onCandidate(c),
        log: (s) => this.log(s),
      });
      try {
        await this.discovery.start();
        this.log(`LAN discovery on UDP port ${this.discovery.port ?? config.discoveryPort}`);
      } catch (err) {
        // Discovery is a convenience; manual peers still work without it.
        this.log(`LAN discovery unavailable: ${describeError(err)}`);
        this.discovery = undefined;
      }
    }

    this.heartbeat = setInterval(() => void this.checkPeers(), this.deps.heartbeatMs ?? HEARTBEAT_MS);
    this.heartbeat.unref?.();
    this.running = true;
    this.ensurePollers();
    void this.checkPeers();
  }

  // Announce on the LAN now rather than at the next interval.
  announceNow(): void {
    this.discovery?.announce();
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const poller of this.pollers.values()) poller.abort();
    this.pollers.clear();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    await this.discovery?.stop();
    this.discovery = undefined;
    await this.server?.close();
    this.server = undefined;
  }

  // -- peers ----------------------------------------------------------------

  private async call<T>(
    // id: who we expect to answer; unknown only for a first hello.
    peer: { host: string; port: number; id?: string },
    p: NodePath,
    body: unknown,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<T> {
    try {
      return await callNode<T>({
        secret: this.deps.config.secret,
        selfId: this.id,
        to: peer.id,
        host: peer.host,
        port: peer.port,
        path: p,
        body,
        timeoutMs,
        signal,
      });
    } catch (err) {
      // It removed us, and we missed its goodbye: forget it too.
      if (peer.id && isRemovedError(err) && this.registry.remove(peer.id)) {
        this.log(`Node ${peer.id} removed this node; removed it here too`);
      }
      throw err;
    }
  }

  // Call an address and trust what answers only if it signs its answer with
  // the shared secret and, when we expect someone in particular, is them.
  async verifyPeer(
    host: string,
    port: number,
    source: PeerSource,
    expectedId?: string
  ): Promise<Peer> {
    const info = await this.call<NodeInfo>({ host, port, id: expectedId }, "/v1/hello", this.info(), 5_000);
    if (typeof info.id !== "string" || typeof info.name !== "string") {
      throw new NodeCallError("invalid hello answer", "protocol");
    }
    if (info.id === this.id) throw new NodeCallError(this.m().nodeAddSelf, "protocol");
    if (expectedId !== undefined && info.id !== expectedId) {
      throw new NodeCallError(`expected node ${expectedId}, got ${info.id}`, "protocol");
    }
    // We reached it at host:port, so that is where it is — whatever it thinks
    // its own address is.
    const peer = this.registry.upsert({ id: info.id, name: info.name, host, port, source });
    this.ensurePollers();
    return peer;
  }

  // A signed hello from another node: it is who it says (the signature) and
  // wants to be known. Call it back where it says, else where it came from.
  private onHello(info: NodeInfo, remoteAddress: string): NodeInfo {
    if (info.id !== this.id) {
      const existing = this.registry.get(info.id);
      const peer = this.registry.upsert({
        id: info.id,
        name: info.name,
        host: info.host ?? remoteAddress,
        port: info.port,
        source: existing?.source ?? "inbound",
      });
      if (!existing) this.log(`Node "${peer.name}" (${peer.id}) at ${peerAddr(peer)} introduced itself`);
      this.ensurePollers();
    }
    return this.info();
  }

  private async onCandidate(c: Candidate): Promise<void> {
    // Removed here: it stays removed until added by hand.
    if (this.registry.isRemoved(c.id)) return;
    const existing = this.registry.get(c.id);
    // Nothing new, unless it only knows us so far: one that introduced
    // itself (inbound) and is now heard on the LAN is checked, and so shown,
    // as found on the LAN.
    if (
      existing &&
      existing.source !== "inbound" &&
      existing.host === c.host &&
      existing.port === c.port &&
      isOnline(existing)
    ) {
      return;
    }
    // One verification per node at a time: announcements arrive on every
    // broadcast address at once.
    if (this.verifying.has(c.id)) return;
    const attempt = this.verifyPeer(c.host, c.port, "lan", c.id)
      .then((peer) => {
        if (!existing) this.log(`Found node "${peer.name}" (${peer.id}) on the LAN at ${peerAddr(peer)}`);
        return peer;
      })
      .catch((err: unknown) => {
        this.log(`LAN node ${c.id} at ${c.host}:${c.port} did not verify: ${describeError(err)}`);
        return undefined;
      })
      .finally(() => this.verifying.delete(c.id));
    this.verifying.set(c.id, attempt);
    await attempt;
  }

  // Forget a peer on both sides: tell it to forget us (best effort; if it is
  // unreachable now, our refusals tell it later), and refuse it from now on.
  async removePeer(peer: Peer): Promise<void> {
    this.registry.remove(peer.id, { block: true });
    this.pollers.get(peer.id)?.abort();
    try {
      await this.call(peer, "/v1/bye", {}, 3_000);
    } catch {}
  }

  // A peer removed us.
  private onBye(from: string): void {
    const peer = this.registry.get(from);
    if (!peer) return;
    this.registry.remove(from);
    this.pollers.get(from)?.abort();
    this.log(`Node "${peer.name}" (${from}) removed this node; removed it here too`);
  }

  async addPeer(addr: string): Promise<Peer> {
    const parsed = parseNodeAddress(addr, this.deps.config.port);
    if (!parsed) throw new NodeCallError(this.m().nodeAddUsage, "protocol");
    return this.verifyPeer(parsed.host, parsed.port, "manual");
  }

  // Say hello to every peer: keeps them online in each other's lists, and
  // tells us which are gone.
  async checkPeers(): Promise<void> {
    this.registry.prune();
    await Promise.all(
      this.registry.list().map(async (peer) => {
        try {
          await this.verifyPeer(peer.host, peer.port, peer.source, peer.id);
        } catch (err) {
          this.registry.markError(peer.id, describeError(err));
        }
      })
    );
  }

  // -- WeChat side ----------------------------------------------------------

  // A message from this node's own WeChat. True when it was dealt with here
  // (a /node command, or forwarded to the node the user controls); false when
  // the daemon should handle it as usual.
  async handleIncoming(msg: PendingMessage, files: string[] = []): Promise<boolean> {
    // Already forwarded once: never again, or two nodes controlling each
    // other would bounce a message forever.
    if (isRemoteUser(msg.fromUserId)) return false;

    const command = parseNodeCommand(msg.text);
    if (command) {
      await this.reply(msg.fromUserId, await this.runCommand(msg.fromUserId, command));
      return true;
    }

    const controlId = this.registry.getControl(msg.fromUserId);
    if (controlId === undefined) return false;
    const peer = this.registry.get(controlId);
    if (!peer) {
      this.registry.clearControl(msg.fromUserId);
      await this.reply(msg.fromUserId, this.m().nodeControlGone);
      return false;
    }
    try {
      await this.forward(peer, msg, files);
      this.registry.touch(peer.id);
      this.log(`Forwarded a message from ${msg.fromUserId} to node "${peer.name}"`);
    } catch (err) {
      const reason = describeError(err);
      this.registry.markError(peer.id, reason);
      this.log(`Forward to node "${peer.name}" failed: ${reason}`);
      await this.reply(msg.fromUserId, this.m().nodeForwardFailed(peer.name, reason));
    }
    return true;
  }

  private async reply(userId: string, text: string): Promise<void> {
    try {
      await this.deps.sendText(userId, text);
    } catch (err) {
      this.log(`Node reply to ${userId} failed: ${describeError(err)}`);
    }
  }

  async forward(peer: Peer, msg: PendingMessage, files: string[] = []): Promise<void> {
    // Files share one request, so they share its budget; one that does not
    // fit stays behind (its path in the text points nowhere on the peer).
    const attachments: Attachment[] = [];
    let budget = MAX_FILE_BYTES;
    for (const file of files) {
      try {
        const size = fs.statSync(file).size;
        if (size > budget) {
          this.log(`Not forwarding ${path.basename(file)} (${size} bytes): over the ${MAX_FILE_BYTES}-byte limit`);
          continue;
        }
        budget -= size;
        attachments.push({
          placeholder: file,
          name: path.basename(file),
          data: fs.readFileSync(file).toString("base64"),
        });
      } catch {}
    }
    const payload: ForwardPayload = {
      origin: { nodeId: this.id, nodeName: this.name, userId: msg.fromUserId },
      // WeChat sends message ids as JSON numbers, whatever types.ts says.
      message: { id: String(msg.id), text: msg.text, timestamp: msg.timestamp, quote: msg.quote },
      attachments,
    };
    const timeout = attachments.length > 0 ? 60_000 : 10_000;
    try {
      await this.call(peer, "/v1/message", payload, timeout);
    } catch (err) {
      if (!(err instanceof NodeCallError && err.kind === "remote" && err.message.startsWith("unknown node"))) {
        throw err;
      }
      await this.verifyPeer(peer.host, peer.port, peer.source, peer.id);
      await this.call(peer, "/v1/message", payload, timeout);
    }
  }

  async runCommand(userId: string, cmd: NodeCommand): Promise<string> {
    const m = this.m();
    switch (cmd.kind) {
      case "help":
        return m.nodeHelp;
      case "list":
        return this.listText(userId);
      case "local": {
        const was = this.registry.getControl(userId);
        this.registry.clearControl(userId);
        return was === undefined ? m.nodeAlreadyLocal(this.name) : m.nodeBackLocal(this.name);
      }
      case "add": {
        if (!cmd.addr) return m.nodeAddUsage;
        if (!parseNodeAddress(cmd.addr, this.deps.config.port)) return m.nodeAddUsage;
        try {
          const peer = await this.addPeer(cmd.addr);
          return m.nodeAdded(peer.name, peerAddr(peer), this.registry.numberOf(peer.id));
        } catch (err) {
          return m.nodeAddFailed(cmd.addr, describeError(err));
        }
      }
      case "remove": {
        if (!cmd.selector) return m.nodeRmUsage;
        const peer = this.registry.find(cmd.selector);
        if (!peer) return m.nodeNotFound(cmd.selector);
        const wasControlling = this.registry.getControl(userId) === peer.id;
        await this.removePeer(peer);
        return m.nodeRemoved(peer.name, wasControlling);
      }
      case "use": {
        const peer = this.registry.find(cmd.selector);
        if (!peer) return m.nodeNotFound(cmd.selector);
        this.registry.setControl(userId, peer.id);
        return m.nodeControlling(
          peer.name,
          this.registry.numberOf(peer.id),
          isOnline(peer) ? "" : m.nodeOfflineWarn
        );
      }
    }
  }

  listText(userId: string, now: number = Date.now()): string {
    const m = this.m();
    const lang = this.deps.lang?.() ?? getLang();
    const peers = this.registry.list();
    const control = this.registry.getControl(userId);
    const current = peers.find((p) => p.id === control);
    const mark = (on: boolean): string => (on ? "👉" : "  ");
    const lines = [m.nodeSelfEntry(mark(current === undefined), this.name)];
    peers.forEach((p, i) => {
      const status = isOnline(p, now) ? m.nodeOnline : m.nodeOffline(formatAgo(now - p.lastSeen, lang));
      lines.push(
        m.nodePeerEntry(mark(p.id === control), i + 1, p.name, peerAddr(p), status, m.nodeSource(p.source))
      );
    });
    return [
      m.nodeListHeader(peers.length + 1),
      lines.join("\n"),
      peers.length === 0 ? m.nodeNoPeers : "",
      m.nodeListFooter(current ? `${this.registry.numberOf(current.id)}. ${current.name}` : m.nodeLocalName(this.name)),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  // -- node side ------------------------------------------------------------

  // A message forwarded from another node: handle it as our own, from a
  // sender whose replies go back there.
  private async onMessage(payload: ForwardPayload): Promise<void> {
    const { origin, message } = payload;
    // Replies go back to the origin at the address we know it under, so a node
    // we do not know (we removed it, or lost nodes.json) has to say hello
    // first; the sender does that and retries (see forward).
    if (!this.registry.get(origin.nodeId)) {
      throw new Error(`unknown node ${origin.nodeId}: say hello first`);
    }
    let text = message.text;
    const safeId = message.id.replace(/[^A-Za-z0-9_-]/g, "_");
    payload.attachments.forEach((a, i) => {
      const ext = path.extname(a.name).replace(/[^A-Za-z0-9.]/g, "").slice(0, 8);
      const file = path.join(this.deps.mediaDir, `node-${origin.nodeId}-${safeId}-${i + 1}${ext}`);
      try {
        fs.mkdirSync(this.deps.mediaDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, Buffer.from(a.data, "base64"), { mode: 0o600 });
        text = text.split(a.placeholder).join(file);
      } catch (err) {
        this.log(`Saving a forwarded attachment failed: ${describeError(err)}`);
      }
    });
    const pending: PendingMessage = {
      id: message.id,
      fromUserId: encodeRemoteUser(origin.nodeId, origin.userId),
      text,
      contextToken: "",
      timestamp: message.timestamp,
      rawItems: [],
      quote: message.quote,
    };
    this.log(`Message from node "${origin.nodeName}": ${text.slice(0, 60)}`);
    await this.deps.routeLocal(pending);
  }

  // Another node sends one of our WeChat users something: a reply to a message
  // we forwarded. Tag it with who answered.
  // -- replies for a node that cannot be called -----------------------------

  private get spoolDir(): string {
    return this.deps.spoolDir ?? NODE_SPOOL_DIR;
  }

  // A peer collects what could not be sent to it, after reporting what it did
  // with the last batch. Held open until there is something, or waitMs.
  private async onPoll(payload: PollPayload, from: string, gone: () => boolean): Promise<PollResult> {
    for (const ack of payload.acks) complete(this.spoolDir, from, ack);
    // Its poll is contact: it is online, even if we cannot call it.
    this.registry.touch(from);
    const end = Date.now() + payload.waitMs;
    for (;;) {
      const entries = pending(this.spoolDir, from, MAX_FILE_BYTES);
      if (entries.length > 0 || Date.now() >= end || gone() || !this.running) return { entries };
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  // One long poll per known peer, for as long as it is known.
  private ensurePollers(): void {
    if (!this.running) return;
    for (const peer of this.registry.list()) {
      if (this.pollers.has(peer.id)) continue;
      const ac = new AbortController();
      this.pollers.set(peer.id, ac);
      void this.pollPeer(peer.id, ac.signal).finally(() => {
        if (this.pollers.get(peer.id) === ac) this.pollers.delete(peer.id);
      });
    }
  }

  private async pollPeer(peerId: string, signal: AbortSignal): Promise<void> {
    let acks: SpoolOutcome[] = [];
    // What was sent for recent entries, so an entry handed out again (our ack
    // got lost) is acknowledged without sending it twice.
    const done = new Map<string, SpoolOutcome>();
    while (!signal.aborted) {
      const peer = this.registry.get(peerId);
      if (!peer) return;
      let result: PollResult;
      try {
        result = await this.call<PollResult>(
          peer,
          "/v1/poll",
          { acks, waitMs: POLL_WAIT_MS },
          POLL_WAIT_MS + 10_000,
          signal
        );
      } catch {
        // Unreachable, or not running this version yet: try again later. The
        // heartbeat reports the peer's state.
        await sleep(this.deps.pollRetryMs ?? POLL_RETRY_MS, signal);
        continue;
      }
      acks = [];
      for (const entry of Array.isArray(result.entries) ? result.entries : []) {
        let outcome = done.get(entry.id);
        if (!outcome) {
          try {
            if (entry.payload?.from?.nodeId !== peerId) throw new Error("reply from another node");
            outcome = { id: entry.id, result: await this.onSend(entry.payload) };
          } catch (err) {
            outcome = { id: entry.id, error: describeError(err) };
          }
          done.set(entry.id, outcome);
          if (done.size > 200) done.delete(done.keys().next().value ?? "");
        }
        acks.push(outcome);
      }
    }
  }

  private async onSend(payload: SendPayload): Promise<SendResult> {
    const tag = this.m().nodeReplyTag(payload.from.nodeName);
    const result: SendResult = { chunks: [], imageIds: [] };
    if (payload.text !== undefined) {
      result.chunks = await this.deps.sendText(payload.toUserId, `${tag} ${payload.text}`);
    }
    if (payload.image) {
      const ext = path.extname(payload.image.name).replace(/[^A-Za-z0-9.]/g, "").slice(0, 8);
      const file = path.join(
        this.deps.mediaDir,
        `node-out-${payload.from.nodeId}-${crypto.randomBytes(8).toString("hex")}${ext}`
      );
      fs.mkdirSync(this.deps.mediaDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, Buffer.from(payload.image.data, "base64"), { mode: 0o600 });
      try {
        // A session sends its caption as text first and the image bare, and
        // that text is already tagged: only a caption that came with the image
        // is sent (and tagged) here.
        if (payload.image.caption) {
          const caption = `${tag} ${payload.image.caption}`;
          result.chunks.push(...(await this.deps.sendText(payload.toUserId, caption)));
        }
        result.imageIds = await this.deps.sendImage(payload.toUserId, file);
      } finally {
        try {
          fs.unlinkSync(file);
        } catch {}
      }
    }
    return result;
  }

  // Send to a remote user from this process (the daemon's own replies).
  relay(address: string, content: RelayContent): Promise<SendResult> {
    return relaySend(
      {
        config: this.deps.config,
        registry: this.registry,
        spoolDir: this.spoolDir,
        spoolWaitMs: this.deps.spoolWaitMs,
      },
      address,
      content
    );
  }
}
