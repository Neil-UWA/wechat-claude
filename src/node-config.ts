// The `node` section of ~/.claude/wechat/config.json: whether this machine
// takes part in a multi-node setup, and how.
//
//   "node": {
//     "secret": "…",            // shared by all of the user's nodes; required
//     "name": "office-mac",     // shown in /node; default: the hostname
//     "port": 47321,            // TCP, node-to-node requests
//     "discoveryPort": 47322,   // UDP, LAN announcements
//     "discovery": true,        // announce and listen on the LAN
//     "advertiseHost": "1.2.3.4", // the address other nodes should call back
//     "bindHost": "100.64.0.5",   // listen on this address only; default: all
//     "enabled": true
//   }

import os from "node:os";
import { CONFIG_FILE } from "./paths.js";
import { MIN_SECRET_LENGTH } from "./node-auth.js";
import { readJsonObject, readJsonObjectOrEmpty, writeJsonAtomic } from "./json-file.js";

export const DEFAULT_NODE_PORT = 47321;
export const DEFAULT_DISCOVERY_PORT = 47322;

export type NodeConfig = {
  enabled: boolean;
  // Why it is not enabled, when it is not.
  disabledReason?: "no-secret" | "short-secret" | "off";
  secret: string;
  name: string;
  port: number;
  discoveryPort: number;
  discovery: boolean;
  advertiseHost?: string;
  // The local address the TCP server listens on (e.g. a Tailscale/VPN one);
  // unset: every interface, which LAN peers and `node add` by IP need.
  bindHost?: string;
};

export function defaultNodeName(): string {
  return os.hostname().replace(/\.local$/i, "") || "node";
}

function port(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 65536
    ? value
    : fallback;
}

export function parseNodeConfig(root: Record<string, unknown> | null): NodeConfig {
  const raw = root?.node;
  const node =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const secret = typeof node.secret === "string" ? node.secret : "";
  const name =
    typeof node.name === "string" && node.name.trim() !== ""
      ? node.name.trim()
      : defaultNodeName();
  const config: NodeConfig = {
    enabled: false,
    secret,
    name,
    port: port(node.port, DEFAULT_NODE_PORT),
    discoveryPort: port(node.discoveryPort, DEFAULT_DISCOVERY_PORT),
    discovery: node.discovery !== false,
    advertiseHost:
      typeof node.advertiseHost === "string" && node.advertiseHost.trim() !== ""
        ? node.advertiseHost.trim()
        : undefined,
    bindHost:
      typeof node.bindHost === "string" && node.bindHost.trim() !== ""
        ? node.bindHost.trim()
        : undefined,
  };
  if (secret === "") config.disabledReason = "no-secret";
  else if (secret.length < MIN_SECRET_LENGTH) config.disabledReason = "short-secret";
  else if (node.enabled === false) config.disabledReason = "off";
  else config.enabled = true;
  return config;
}

export function readNodeConfig(file: string = CONFIG_FILE): NodeConfig {
  return parseNodeConfig(readJsonObject(file));
}

// Merge `patch` into the node section; undefined removes a key. False when the
// config file is corrupt (it is left alone) or cannot be written.
export function updateNodeConfig(
  patch: Record<string, unknown>,
  file: string = CONFIG_FILE
): boolean {
  const root = readJsonObjectOrEmpty(file);
  if (root === null) return false;
  const existing =
    typeof root.node === "object" && root.node !== null && !Array.isArray(root.node)
      ? (root.node as Record<string, unknown>)
      : {};
  const next: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  root.node = next;
  return writeJsonAtomic(file, root);
}
