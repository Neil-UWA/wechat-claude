// A WeChat user who reached this node through another node.
//
// Node A receives the user's message on its own WeChat account and forwards it
// to node B. B cannot answer that user on its own account — WeChat user ids
// are per-bot — so on B the message's sender is an address that names the
// origin node as well: `node~<origin id>~<user id>`. Everything on B that
// replies (the daemon's command answers, a Claude session's wechat_send_text,
// the end-of-run notice) sends to that address, and ILinkClient hands any send
// to such an address back to the origin node instead of to WeChat.
//
// The address is also a filename part (typing markers, reply markers), so it
// keeps to characters those already allow.

const PREFIX = "node~";
const NODE_ID = /^[0-9a-f]{16}$/;
const REMOTE = /^node~([0-9a-f]{16})~(.+)$/;

export type RemoteUser = { nodeId: string; userId: string };

export function isNodeId(value: string): boolean {
  return NODE_ID.test(value);
}

export function encodeRemoteUser(nodeId: string, userId: string): string {
  if (!isNodeId(nodeId)) throw new Error(`Invalid node id: ${nodeId}`);
  if (userId === "") throw new Error("Empty user id");
  // Never nest: a message is only forwarded from the node the user wrote to.
  if (userId.startsWith(PREFIX)) throw new Error("User id is already remote");
  return `${PREFIX}${nodeId}~${userId}`;
}

export function decodeRemoteUser(address: string): RemoteUser | undefined {
  const m = REMOTE.exec(address);
  if (!m) return undefined;
  const [, nodeId, userId] = m;
  if (nodeId === undefined || userId === undefined) return undefined;
  return { nodeId, userId };
}

export function isRemoteUser(address: string): boolean {
  return decodeRemoteUser(address) !== undefined;
}
