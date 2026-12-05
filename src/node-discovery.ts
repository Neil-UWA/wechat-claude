// Finding the user's other nodes on the same network.
//
// Every node broadcasts a small signed UDP announcement ("I am <id>, call me
// on port <port>") every 30 seconds and listens for the others'. An
// announcement only proposes a peer: whoever hears one still has to call that
// address and get a signed answer from the node with that id before trusting
// it (NodeService.verifyPeer), since a datagram's source address is easy to
// fake and a recorded announcement easy to replay.

import dgram from "node:dgram";
import os from "node:os";
import { newNonce, signPacket, verifyPacket, MAX_SKEW_MS } from "./node-auth.js";
import { isNodeId } from "./remote-user.js";

export const ANNOUNCE_TYPE = "wechat-claude-node";
export const ANNOUNCE_INTERVAL_MS = 30_000;

export type Announcement = { id: string; name: string; port: number };
export type Candidate = Announcement & { host: string };
export type Target = { host: string; port: number };

export function encodeAnnouncement(
  secret: string,
  self: Announcement,
  now: number = Date.now()
): Buffer {
  const packet = signPacket(secret, {
    t: ANNOUNCE_TYPE,
    v: 1,
    id: self.id,
    name: self.name,
    port: self.port,
    ts: now,
    nonce: newNonce(),
  });
  return Buffer.from(JSON.stringify(packet));
}

export function decodeAnnouncement(
  secret: string,
  data: Buffer,
  now: number = Date.now()
): Announcement | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString("utf-8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const p = parsed as Record<string, unknown>;
  if (p.t !== ANNOUNCE_TYPE || p.v !== 1) return undefined;
  if (typeof p.id !== "string" || !isNodeId(p.id)) return undefined;
  if (typeof p.name !== "string" || typeof p.port !== "number" || typeof p.ts !== "number") {
    return undefined;
  }
  if (!Number.isInteger(p.port) || p.port <= 0 || p.port >= 65536) return undefined;
  if (Math.abs(now - p.ts) > MAX_SKEW_MS) return undefined;
  if (!verifyPacket(secret, p)) return undefined;
  return { id: p.id, name: p.name.slice(0, 64), port: p.port };
}

// The subnet broadcast address of an IPv4 interface, e.g. 192.168.1.37/24 ->
// 192.168.1.255. Some routers drop the limited broadcast (255.255.255.255)
// but pass the directed one, so both are used.
export function directedBroadcast(address: string, netmask: string): string | undefined {
  const a = address.split(".").map(Number);
  const m = netmask.split(".").map(Number);
  if (a.length !== 4 || m.length !== 4) return undefined;
  if ([...a, ...m].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return a.map((octet, i) => (octet | (~(m[i] ?? 0) & 255)) & 255).join(".");
}

export function broadcastTargets(
  port: number,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): Target[] {
  const hosts = new Set<string>(["255.255.255.255"]);
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      const b = directedBroadcast(info.address, info.netmask);
      if (b) hosts.add(b);
    }
  }
  return [...hosts].map((host) => ({ host, port }));
}

export type DiscoveryOptions = {
  secret: string;
  self: () => Announcement;
  listenPort: number;
  // Where to send announcements; default: every broadcast address, on
  // listenPort.
  targets?: () => Target[];
  intervalMs?: number;
  onCandidate: (c: Candidate) => void;
  log?: (s: string) => void;
};

export class NodeDiscovery {
  private socket: dgram.Socket | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly opts: DiscoveryOptions) {}

  get port(): number | undefined {
    return this.socket?.address().port;
  }

  start(): Promise<void> {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    this.socket = socket;
    socket.on("message", (data, rinfo) => {
      const a = decodeAnnouncement(this.opts.secret, data);
      if (!a || a.id === this.opts.self().id) return;
      this.opts.onCandidate({ ...a, host: rinfo.address });
    });
    socket.on("error", (err) => this.opts.log?.(`Discovery socket error: ${err.message}`));
    return new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(this.opts.listenPort, () => {
        socket.off("error", reject);
        try {
          socket.setBroadcast(true);
        } catch {}
        this.announce();
        this.timer = setInterval(() => this.announce(), this.opts.intervalMs ?? ANNOUNCE_INTERVAL_MS);
        this.timer.unref?.();
        resolve();
      });
    });
  }

  announce(): void {
    const socket = this.socket;
    if (!socket) return;
    const packet = encodeAnnouncement(this.opts.secret, this.opts.self());
    const targets = this.opts.targets?.() ?? broadcastTargets(this.opts.listenPort);
    for (const t of targets) {
      if (!Number.isInteger(t.port) || t.port <= 0 || t.port >= 65536) continue;
      try {
        socket.send(packet, t.port, t.host, (err) => {
          // Unreachable broadcast addresses (an interface going down) are routine.
          if (err) this.opts.log?.(`Announce to ${t.host}:${t.port} failed: ${err.message}`);
        });
      } catch (err) {
        // dgram throws synchronously on some bad targets; an announcement
        // must never take the daemon down.
        this.opts.log?.(`Announce to ${t.host}:${t.port} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    if (!socket) return Promise.resolve();
    return new Promise((resolve) => socket.close(() => resolve()));
  }
}
