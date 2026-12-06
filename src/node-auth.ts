// Authentication between wechat-claude nodes.
//
// A node that accepts a forwarded message runs it as if its own WeChat user
// had typed it — `/run -y` included — so nothing reaches it without proof of
// the shared secret every node of the user's is configured with
// (`wechat-claude node secret`). Every request, every response and every LAN
// announcement carries an HMAC-SHA256 over its content, a timestamp and a
// nonce:
//
// - the timestamp bounds how long a captured request stays usable,
// - the nonce cache refuses the same request twice inside that window,
// - the request names the node it is for, so a request captured on its way to
//   one node cannot be replayed to another (whose nonce cache never saw it),
// - a response is signed over the request's nonce, so an answer cannot be
//   replayed from another exchange — that is what lets a node verify that an
//   address really is the peer it claims to be (see NodeService.verifyPeer).

import crypto from "node:crypto";

export const MAX_SKEW_MS = 120_000;
export const MIN_SECRET_LENGTH = 16;

export const H_NODE = "x-wc-node";
export const H_TS = "x-wc-ts";
export const H_NONCE = "x-wc-nonce";
export const H_SIG = "x-wc-sig";
// The id of the node the request is for. Only a hello may go without: the
// caller may not know yet who answers at an address.
export const H_TO = "x-wc-to";

export type SignedHeaders = Record<
  typeof H_NODE | typeof H_TS | typeof H_NONCE | typeof H_SIG,
  string
> & { [H_TO]?: string };

function hmac(secret: string, data: string): string {
  return crypto.createHmac("sha256", secret).update(data).digest("hex");
}

function sha256(data: string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function newNonce(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function generateSecret(): string {
  return crypto.randomBytes(24).toString("base64url");
}

// Nonces seen within the skew window. Entries older than the window are
// dropped: a request that old is refused on its timestamp anyway.
export class NonceCache {
  private seen = new Map<string, number>();

  constructor(private readonly windowMs: number = MAX_SKEW_MS * 2) {}

  // True when the nonce is new (and records it); false on a replay.
  claim(nonce: string, now: number = Date.now()): boolean {
    for (const [n, at] of this.seen) {
      if (now - at > this.windowMs) this.seen.delete(n);
    }
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now);
    return true;
  }
}

type RequestParts = {
  method: string;
  path: string;
  nodeId: string;
  // The receiving node's id; empty or absent when the caller does not know it.
  to?: string;
  body: string;
};

function requestString(p: RequestParts, ts: string, nonce: string): string {
  return [p.method.toUpperCase(), p.path, p.nodeId, p.to ?? "", ts, nonce, sha256(p.body)].join("\n");
}

export function signRequest(
  secret: string,
  parts: RequestParts,
  now: number = Date.now(),
  nonce: string = newNonce()
): SignedHeaders {
  const ts = String(now);
  const headers: SignedHeaders = {
    [H_NODE]: parts.nodeId,
    [H_TS]: ts,
    [H_NONCE]: nonce,
    [H_SIG]: hmac(secret, requestString(parts, ts, nonce)),
  };
  if (parts.to) headers[H_TO] = parts.to;
  return headers;
}

export type VerifyResult =
  // `to`: the node the request names as its recipient, "" when none.
  | { ok: true; nodeId: string; to: string; nonce: string }
  | { ok: false; reason: string };

type HeaderBag = Record<string, string | string[] | undefined>;

function header(headers: HeaderBag, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

export function verifyRequest(
  secret: string,
  req: { method: string; path: string; headers: HeaderBag; body: string },
  nonces: NonceCache,
  now: number = Date.now()
): VerifyResult {
  const nodeId = header(req.headers, H_NODE);
  const ts = header(req.headers, H_TS);
  const nonce = header(req.headers, H_NONCE);
  const sig = header(req.headers, H_SIG);
  const to = header(req.headers, H_TO) ?? "";
  if (!nodeId || !ts || !nonce || !sig) return { ok: false, reason: "missing auth headers" };
  const at = Number(ts);
  if (!Number.isFinite(at) || Math.abs(now - at) > MAX_SKEW_MS) {
    return { ok: false, reason: "stale or future timestamp (check the clocks)" };
  }
  const expected = hmac(
    secret,
    requestString({ method: req.method, path: req.path, nodeId, to, body: req.body }, ts, nonce)
  );
  if (!safeEqual(expected, sig)) return { ok: false, reason: "bad signature (secret mismatch?)" };
  // Only a correctly signed request may use up a nonce, or anyone could
  // pre-claim nonces and block real requests.
  if (!nonces.claim(nonce, now)) return { ok: false, reason: "replayed request" };
  return { ok: true, nodeId, to, nonce };
}

// A response is bound to the request that asked for it by the request's nonce.
export function signResponse(
  secret: string,
  requestNonce: string,
  status: number,
  body: string
): string {
  return hmac(secret, ["response", requestNonce, String(status), sha256(body)].join("\n"));
}

export function verifyResponse(
  secret: string,
  requestNonce: string,
  status: number,
  body: string,
  sig: string | null | undefined
): boolean {
  if (!sig) return false;
  return safeEqual(signResponse(secret, requestNonce, status, body), sig);
}

// LAN announcements are single UDP datagrams: the signature covers every other
// field of the packet.
export function signPacket<T extends Record<string, unknown>>(
  secret: string,
  packet: T
): T & { sig: string } {
  return { ...packet, sig: hmac(secret, canonical(packet)) };
}

export function verifyPacket(secret: string, packet: Record<string, unknown>): boolean {
  const { sig, ...rest } = packet;
  if (typeof sig !== "string") return false;
  return safeEqual(hmac(secret, canonical(rest)), sig);
}

// Key order must not matter to the signature: JSON with sorted keys.
function canonical(value: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) sorted[key] = value[key];
  return JSON.stringify(sorted);
}
