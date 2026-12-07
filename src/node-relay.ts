// Sending to a remote user (remote-user.ts): the reply goes back to the node
// the user wrote to, which sends it on its own WeChat account.
//
// Used by ILinkClient for every send to a remote address — from the daemon and
// from each session's MCP server alike — so it works from nothing but what is
// on disk: the node config (secret, name) and the registry (where the origin
// node is).
//
// An origin that cannot be called (it accepts no incoming connections) gets
// the reply through the spool instead: it collects it with its own poll
// (node-spool.ts), and this waits for what it sent.

import fs from "node:fs";
import path from "node:path";
import { decodeRemoteUser } from "./remote-user.js";
import { type NodeConfig, readNodeConfig } from "./node-config.js";
import { NodeRegistry } from "./node-registry.js";
import {
  MAX_FILE_BYTES,
  NodeCallError,
  type SendPayload,
  type SendResult,
  callNode,
} from "./node-transport.js";
import { awaitResult, enqueue } from "./node-spool.js";
import { NODE_SPOOL_DIR } from "./paths.js";

// How long a spooled reply waits for its origin to collect it. The origin
// polls continuously, so this only runs out when it is down too.
export const SPOOL_WAIT_MS = 120_000;

export type RelayContext = {
  config: NodeConfig;
  registry: NodeRegistry;
  spoolDir?: string;
  spoolWaitMs?: number;
};

export type RelayContent =
  | { text: string }
  | { imagePath: string; caption?: string };

export async function relaySend(
  ctx: RelayContext,
  address: string,
  content: RelayContent
): Promise<SendResult> {
  const remote = decodeRemoteUser(address);
  if (!remote) throw new Error(`Not a remote user: ${address}`);
  if (!ctx.config.enabled) {
    throw new Error(`Cannot reply to ${address}: multi-node is not enabled on this machine`);
  }
  const origin = ctx.registry.get(remote.nodeId);
  if (!origin) {
    throw new Error(`Cannot reply to ${address}: node ${remote.nodeId} is unknown here`);
  }
  const payload: SendPayload = {
    toUserId: remote.userId,
    from: { nodeId: ctx.registry.selfId(), nodeName: ctx.config.name },
  };
  if ("text" in content) {
    payload.text = content.text;
  } else {
    const size = fs.statSync(content.imagePath).size;
    if (size > MAX_FILE_BYTES) {
      throw new Error(`Cannot relay ${content.imagePath}: ${size} bytes is over the ${MAX_FILE_BYTES}-byte limit`);
    }
    payload.image = {
      name: path.basename(content.imagePath),
      data: fs.readFileSync(content.imagePath).toString("base64"),
      caption: content.caption,
    };
  }
  let result: SendResult;
  try {
    result = await callNode<SendResult>({
      secret: ctx.config.secret,
      selfId: payload.from.nodeId,
      to: origin.id,
      host: origin.host,
      port: origin.port,
      path: "/v1/send",
      body: payload,
      // An image upload on the other side can take a while.
      timeoutMs: payload.image ? 60_000 : 20_000,
    });
  } catch (err) {
    // Only when it certainly did not arrive: a timeout may have been sent.
    if (!(err instanceof NodeCallError && err.kind === "unreachable")) throw err;
    const dir = ctx.spoolDir ?? NODE_SPOOL_DIR;
    const id = enqueue(dir, origin.id, payload);
    result = await awaitResult(dir, origin.id, id, ctx.spoolWaitMs ?? SPOOL_WAIT_MS);
  }
  return {
    chunks: Array.isArray(result.chunks) ? result.chunks : [],
    imageIds: Array.isArray(result.imageIds) ? result.imageIds : [],
  };
}

export function relayFromDisk(address: string, content: RelayContent): Promise<SendResult> {
  return relaySend({ config: readNodeConfig(), registry: new NodeRegistry() }, address, content);
}
