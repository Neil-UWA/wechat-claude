// Node-to-node requests: a small JSON-over-HTTP API, every request and every
// response signed with the shared secret (node-auth.ts).
//
//   POST /v1/hello    who are you — and remember me (mutual registration)
//   POST /v1/message  a WeChat message forwarded for this node to handle
//   POST /v1/send     send this to your WeChat user (a reply going home)
//   POST /v1/bye      I removed you: forget me too
//   POST /v1/poll     any replies waiting for me? (for a node that cannot be
//                     called, and so collects its replies; see node-spool.ts)

import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Quote, SentChunk } from "./types.js";
import type { SpoolEntry, SpoolOutcome } from "./node-spool.js";
import {
  H_SIG,
  NonceCache,
  newNonce,
  signRequest,
  signResponse,
  verifyRequest,
  verifyResponse,
} from "./node-auth.js";

export const MAX_BODY_BYTES = 64 * 1024 * 1024;
// The most file bytes one request may carry (the attachments of a forwarded
// message, or a relayed image). Base64 grows them by 4/3, and the rest of the
// JSON needs room too: 40 MiB of files is ~53.4 MiB on the wire.
export const MAX_FILE_BYTES = 40 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

export type NodeInfo = {
  id: string;
  name: string;
  port: number;
  // The address to call this node back on, when it is not the one the
  // request came from (NAT, a proxy, a VPN address).
  host?: string;
  version?: string;
};

export type ForwardedMessage = {
  id: string;
  text: string;
  timestamp: number;
  quote?: Quote;
};

// A file the message refers to by its path on the origin node (an image the
// user sent), shipped along so the handling node can read it too.
export type Attachment = {
  // The path as it appears in the message text.
  placeholder: string;
  name: string;
  data: string; // base64
};

export type ForwardPayload = {
  origin: { nodeId: string; nodeName: string; userId: string };
  message: ForwardedMessage;
  attachments: Attachment[];
};

export type SendPayload = {
  // The user's id on the receiving (origin) node.
  toUserId: string;
  from: { nodeId: string; nodeName: string };
  text?: string;
  image?: { name: string; data: string; caption?: string };
};

export type SendResult = { chunks: SentChunk[]; imageIds: string[] };

// What the poller did with the entries of its last poll, and how long to hold
// this one open waiting for more.
export type PollPayload = { acks: SpoolOutcome[]; waitMs: number };
export type PollResult = { entries: SpoolEntry[] };
export const MAX_POLL_WAIT_MS = 25_000;

export type NodePath = "/v1/hello" | "/v1/message" | "/v1/send" | "/v1/poll" | "/v1/bye";

// The error a node answers a peer it removed with; that peer then forgets it
// too (the goodbye may have been missed).
export const REMOVED_ERROR = "removed by that node";

export function isRemovedError(err: unknown): boolean {
  return err instanceof NodeCallError && err.kind === "remote" && err.message === REMOVED_ERROR;
}

export type NodeHandlers = {
  hello(info: NodeInfo, remoteAddress: string): NodeInfo | Promise<NodeInfo>;
  message(payload: ForwardPayload, fromNodeId: string): Promise<void>;
  send(payload: SendPayload, fromNodeId: string): Promise<SendResult>;
  // `gone`: true once the caller hung up, so a long poll can stop waiting.
  poll(payload: PollPayload, fromNodeId: string, gone: () => boolean): Promise<PollResult>;
  bye(fromNodeId: string): void;
  // True for a node this one refuses (the user removed it).
  refuses(fromNodeId: string): boolean;
};

export class NodeCallError extends Error {
  constructor(
    message: string,
    readonly kind: "unreachable" | "timeout" | "auth" | "remote" | "protocol"
  ) {
    super(message);
    this.name = "NodeCallError";
  }
}

export type NodeServer = { port: number; close(): Promise<void> };

// "::ffff:192.168.1.5" -> "192.168.1.5"
export function normalizeAddress(addr: string | undefined): string {
  if (!addr) return "";
  return addr.startsWith("::ffff:") ? addr.slice(7) : addr;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf-8")));
    req.on("error", reject);
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseInfo(v: unknown): NodeInfo | undefined {
  if (!isObject(v)) return undefined;
  if (typeof v.id !== "string" || typeof v.name !== "string" || typeof v.port !== "number") {
    return undefined;
  }
  return {
    id: v.id,
    name: v.name,
    port: v.port,
    host: typeof v.host === "string" ? v.host : undefined,
    version: typeof v.version === "string" ? v.version : undefined,
  };
}

function parseForward(v: unknown): ForwardPayload | undefined {
  if (!isObject(v) || !isObject(v.origin) || !isObject(v.message)) return undefined;
  const o = v.origin;
  const m = v.message;
  if (
    typeof o.nodeId !== "string" ||
    typeof o.nodeName !== "string" ||
    typeof o.userId !== "string" ||
    (typeof m.id !== "string" && typeof m.id !== "number") ||
    typeof m.text !== "string" ||
    typeof m.timestamp !== "number"
  ) {
    return undefined;
  }
  const attachments = Array.isArray(v.attachments)
    ? v.attachments.filter(
        (a): a is Attachment =>
          isObject(a) &&
          typeof a.placeholder === "string" &&
          typeof a.name === "string" &&
          typeof a.data === "string"
      )
    : [];
  return {
    origin: { nodeId: o.nodeId, nodeName: o.nodeName, userId: o.userId },
    message: {
      id: String(m.id),
      text: m.text,
      timestamp: m.timestamp,
      quote: isObject(m.quote) && typeof m.quote.quotedText === "string" ? (m.quote as Quote) : undefined,
    },
    attachments,
  };
}

function parseSend(v: unknown): SendPayload | undefined {
  if (!isObject(v) || typeof v.toUserId !== "string" || !isObject(v.from)) return undefined;
  const f = v.from;
  if (typeof f.nodeId !== "string" || typeof f.nodeName !== "string") return undefined;
  const text = typeof v.text === "string" ? v.text : undefined;
  let image: SendPayload["image"];
  if (isObject(v.image) && typeof v.image.name === "string" && typeof v.image.data === "string") {
    image = {
      name: v.image.name,
      data: v.image.data,
      caption: typeof v.image.caption === "string" ? v.image.caption : undefined,
    };
  }
  if (text === undefined && image === undefined) return undefined;
  return { toUserId: v.toUserId, from: { nodeId: f.nodeId, nodeName: f.nodeName }, text, image };
}

function parsePoll(v: unknown): PollPayload | undefined {
  if (!isObject(v) || !Array.isArray(v.acks) || typeof v.waitMs !== "number") return undefined;
  const acks = v.acks.filter(
    (a): a is SpoolOutcome =>
      isObject(a) &&
      typeof a.id === "string" &&
      (a.error === undefined || typeof a.error === "string") &&
      (a.result === undefined || (isObject(a.result) && Array.isArray(a.result.chunks)))
  );
  return { acks, waitMs: Math.max(0, Math.min(v.waitMs, MAX_POLL_WAIT_MS)) };
}

export function startNodeServer(opts: {
  secret: string;
  // This node's id: requests addressed to another node are refused.
  selfId: string;
  port: number;
  host?: string;
  handlers: NodeHandlers;
  log?: (s: string) => void;
}): Promise<NodeServer> {
  const nonces = new NonceCache();
  const log = opts.log ?? ((): void => {});

  const server = http.createServer((req, res) => {
    void (async (): Promise<void> => {
      let nonce: string | undefined;
      const reply = (status: number, value: unknown): void => {
        const body = JSON.stringify(value);
        const headers: Record<string, string> = { "content-type": "application/json" };
        // Unauthenticated callers get no signature: there is no request nonce
        // of theirs worth binding an answer to.
        if (nonce) headers[H_SIG] = signResponse(opts.secret, nonce, status, body);
        res.writeHead(status, headers);
        res.end(body);
      };
      try {
        const url = new URL(req.url ?? "/", "http://node");
        if (req.method !== "POST") {
          reply(405, { error: "method not allowed" });
          return;
        }
        const body = await readBody(req);
        const auth = verifyRequest(opts.secret, {
          method: req.method,
          path: url.pathname,
          headers: req.headers,
          body,
        }, nonces);
        if (!auth.ok) {
          log(`Node request refused from ${normalizeAddress(req.socket.remoteAddress)}: ${auth.reason}`);
          reply(401, { error: auth.reason });
          return;
        }
        nonce = auth.nonce;
        // A request for another node was captured and replayed here; one
        // naming no node at all is only acceptable as a first hello.
        if (auth.to !== opts.selfId && !(auth.to === "" && url.pathname === "/v1/hello")) {
          log(`Node request refused from ${normalizeAddress(req.socket.remoteAddress)}: addressed to ${auth.to || "no node"}`);
          reply(403, { error: auth.to ? `addressed to node ${auth.to}, not this one` : "request names no node" });
          return;
        }
        if (opts.handlers.refuses(auth.nodeId)) {
          reply(403, { error: REMOVED_ERROR });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          reply(400, { error: "invalid JSON" });
          return;
        }
        switch (url.pathname) {
          case "/v1/hello": {
            const info = parseInfo(parsed);
            if (!info || info.id !== auth.nodeId) {
              reply(400, { error: "invalid hello" });
              return;
            }
            const mine = await opts.handlers.hello(info, normalizeAddress(req.socket.remoteAddress));
            reply(200, mine);
            return;
          }
          case "/v1/message": {
            const payload = parseForward(parsed);
            if (!payload || payload.origin.nodeId !== auth.nodeId) {
              reply(400, { error: "invalid message" });
              return;
            }
            await opts.handlers.message(payload, auth.nodeId);
            reply(202, { ok: true });
            return;
          }
          case "/v1/send": {
            const payload = parseSend(parsed);
            if (!payload || payload.from.nodeId !== auth.nodeId) {
              reply(400, { error: "invalid send" });
              return;
            }
            const result = await opts.handlers.send(payload, auth.nodeId);
            reply(200, result);
            return;
          }
          case "/v1/bye": {
            opts.handlers.bye(auth.nodeId);
            reply(200, { ok: true });
            return;
          }
          case "/v1/poll": {
            const payload = parsePoll(parsed);
            if (!payload) {
              reply(400, { error: "invalid poll" });
              return;
            }
            let gone = false;
            res.on("close", () => (gone = true));
            const result = await opts.handlers.poll(payload, auth.nodeId, () => gone);
            reply(200, result);
            return;
          }
          default:
            reply(404, { error: "not found" });
        }
      } catch (err) {
        reply(500, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host || "0.0.0.0", () => {
      server.off("error", reject);
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

// Host for a URL: IPv6 literals go in brackets.
function urlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export async function callNode<T>(opts: {
  secret: string;
  selfId: string;
  // The id of the node expected at host:port; only a hello may leave it out.
  to?: string;
  host: string;
  port: number;
  path: NodePath;
  body: unknown;
  timeoutMs?: number;
  // Cancels the call (a poller shutting down).
  signal?: AbortSignal;
}): Promise<T> {
  const body = JSON.stringify(opts.body);
  const nonce = newNonce();
  const headers = signRequest(
    opts.secret,
    { method: "POST", path: opts.path, nodeId: opts.selfId, to: opts.to, body },
    Date.now(),
    nonce
  );
  let res: Response;
  try {
    res = await fetch(`http://${urlHost(opts.host)}:${opts.port}${opts.path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
      signal: AbortSignal.any([
        AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        ...(opts.signal ? [opts.signal] : []),
      ]),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new NodeCallError(`timed out after ${opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`, "timeout");
    }
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
    throw new NodeCallError(cause || (err instanceof Error ? err.message : String(err)), "unreachable");
  }
  const text = await res.text();
  if (!verifyResponse(opts.secret, nonce, res.status, text, res.headers.get(H_SIG))) {
    // A 401 from a node with another secret carries no signature either.
    throw new NodeCallError(
      res.status === 401 ? "authentication failed (secret mismatch?)" : "unsigned or forged response",
      "auth"
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new NodeCallError("invalid JSON response", "protocol");
  }
  if (!res.ok) {
    const msg = isObject(parsed) && typeof parsed.error === "string" ? parsed.error : `HTTP ${res.status}`;
    throw new NodeCallError(msg, "remote");
  }
  return parsed as T;
}

