// What this node knows about the others: ~/.claude/wechat/nodes.json.
//
// - `self.id`: this node's id, made once and kept, so other nodes recognise it
//   across restarts and address changes.
// - `peers`: the other nodes, found on the LAN, added by hand, or that added
//   this one. A peer's number in /node is its position here (oldest first).
// - `control`: WeChat user -> the peer that user's messages are forwarded to.
//   No entry means the user is controlling this node.
//
// The daemon writes it; an MCP server reads it to relay a reply back to the
// node a message came from. Writes are atomic (temp file + rename), so a
// reader never sees half a file.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NODES_FILE } from "./paths.js";
import { isNodeId } from "./remote-user.js";

export type PeerSource = "lan" | "manual" | "inbound";

export type Peer = {
  id: string;
  name: string;
  host: string;
  port: number;
  source: PeerSource;
  addedAt: number;
  // Last successful contact (an announcement verified, or a signed answer).
  lastSeen: number;
  // The last failure to reach it, cleared by the next success.
  lastError?: string;
};

type NodesFile = {
  self: { id: string };
  peers: Peer[];
  control: Record<string, string>;
};

// A peer is online when it answered within this long. The heartbeat calls
// every peer every 30s, so this allows for two missed rounds and a slow one.
export const ONLINE_WINDOW_MS = 100_000;
// Peers that were only ever discovered are forgotten after this long silent;
// peers the user added by hand are kept until removed.
export const FORGET_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

function newNodeId(): string {
  return crypto.randomBytes(8).toString("hex");
}

function isPeer(value: unknown): value is Peer {
  if (typeof value !== "object" || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.id === "string" &&
    isNodeId(p.id) &&
    typeof p.name === "string" &&
    typeof p.host === "string" &&
    typeof p.port === "number" &&
    (p.source === "lan" || p.source === "manual" || p.source === "inbound") &&
    typeof p.addedAt === "number" &&
    typeof p.lastSeen === "number"
  );
}

export type PeerUpdate = {
  id: string;
  name: string;
  host: string;
  port: number;
  source: PeerSource;
};

export class NodeRegistry {
  constructor(private readonly file: string = NODES_FILE) {}

  private read(): NodesFile {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf-8"));
    } catch {
      parsed = undefined;
    }
    const obj =
      typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)
        : {};
    const selfRaw = obj.self as Record<string, unknown> | undefined;
    const selfId =
      typeof selfRaw?.id === "string" && isNodeId(selfRaw.id) ? selfRaw.id : undefined;
    const peers = Array.isArray(obj.peers) ? obj.peers.filter(isPeer) : [];
    const control: Record<string, string> = {};
    if (typeof obj.control === "object" && obj.control !== null) {
      for (const [user, id] of Object.entries(obj.control as Record<string, unknown>)) {
        if (typeof id === "string") control[user] = id;
      }
    }
    const data: NodesFile = { self: { id: selfId ?? newNodeId() }, peers, control };
    // The id has to be the same the next time it is read.
    if (selfId === undefined) this.write(data);
    return data;
  }

  private write(data: NodesFile): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }

  private mutate<T>(fn: (data: NodesFile) => T): T {
    const data = this.read();
    const result = fn(data);
    this.write(data);
    return result;
  }

  selfId(): string {
    return this.read().self.id;
  }

  // Oldest first: the order /node numbers them in.
  list(): Peer[] {
    return [...this.read().peers].sort((a, b) => a.addedAt - b.addedAt);
  }

  get(id: string): Peer | undefined {
    return this.read().peers.find((p) => p.id === id);
  }

  // Record a peer that just proved who it is. A peer the user added by hand
  // stays "manual" whatever else later finds it; anything else takes the
  // latest source. Contact counts as seen.
  upsert(update: PeerUpdate, now: number = Date.now()): Peer {
    return this.mutate((data) => {
      if (update.id === data.self.id) throw new Error("A node cannot be its own peer");
      const existing = data.peers.find((p) => p.id === update.id);
      if (existing) {
        existing.name = update.name;
        existing.host = update.host;
        existing.port = update.port;
        if (existing.source !== "manual") existing.source = update.source;
        existing.lastSeen = now;
        delete existing.lastError;
        return { ...existing };
      }
      const peer: Peer = { ...update, addedAt: now, lastSeen: now };
      data.peers.push(peer);
      return { ...peer };
    });
  }

  touch(id: string, now: number = Date.now()): void {
    this.mutate((data) => {
      const p = data.peers.find((x) => x.id === id);
      if (!p) return;
      p.lastSeen = now;
      delete p.lastError;
    });
  }

  markError(id: string, error: string): void {
    this.mutate((data) => {
      const p = data.peers.find((x) => x.id === id);
      if (p) p.lastError = error;
    });
  }

  // Removes the peer and every user's control of it.
  remove(id: string): boolean {
    return this.mutate((data) => {
      const before = data.peers.length;
      data.peers = data.peers.filter((p) => p.id !== id);
      for (const [user, target] of Object.entries(data.control)) {
        if (target === id) delete data.control[user];
      }
      return data.peers.length !== before;
    });
  }

  // Drop discovered peers that have been silent for too long. Returns what was
  // dropped. A peer someone is controlling is kept: dropping it would silently
  // send that user's messages to this node instead.
  prune(now: number = Date.now()): Peer[] {
    return this.mutate((data) => {
      const controlled = new Set(Object.values(data.control));
      const dropped = data.peers.filter(
        (p) => p.source !== "manual" && !controlled.has(p.id) && now - p.lastSeen > FORGET_AFTER_MS
      );
      data.peers = data.peers.filter((p) => !dropped.includes(p));
      return dropped;
    });
  }

  // A peer by its /node number, id (or a unique prefix of at least 4), name
  // (case-insensitive), or address (host, or host:port).
  find(selector: string): Peer | undefined {
    const peers = this.list();
    const sel = selector.trim();
    if (/^\d+$/.test(sel)) {
      const n = Number(sel);
      return n >= 1 ? peers[n - 1] : undefined;
    }
    const lower = sel.toLowerCase();
    const byId = peers.find((p) => p.id === lower);
    if (byId) return byId;
    const byName = peers.filter((p) => p.name.toLowerCase() === lower);
    if (byName.length === 1) return byName[0];
    const byAddr = peers.filter(
      (p) => p.host.toLowerCase() === lower || `${p.host}:${p.port}`.toLowerCase() === lower
    );
    if (byAddr.length === 1) return byAddr[0];
    if (lower.length >= 4) {
      const byPrefix = peers.filter((p) => p.id.startsWith(lower));
      if (byPrefix.length === 1) return byPrefix[0];
    }
    return undefined;
  }

  // The number /node shows for a peer (1-based), or 0 if it is unknown.
  numberOf(id: string): number {
    return this.list().findIndex((p) => p.id === id) + 1;
  }

  getControl(userId: string): string | undefined {
    return this.read().control[userId];
  }

  setControl(userId: string, peerId: string): void {
    this.mutate((data) => {
      data.control[userId] = peerId;
    });
  }

  clearControl(userId: string): void {
    this.mutate((data) => {
      delete data.control[userId];
    });
  }
}

export function isOnline(peer: Peer, now: number = Date.now()): boolean {
  return now - peer.lastSeen <= ONLINE_WINDOW_MS;
}
