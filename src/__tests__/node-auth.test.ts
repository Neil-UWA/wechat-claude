import { describe, it, expect } from "vitest";
import {
  H_SIG,
  MAX_SKEW_MS,
  NonceCache,
  generateSecret,
  signPacket,
  signRequest,
  signResponse,
  verifyPacket,
  verifyRequest,
  verifyResponse,
} from "../node-auth.js";

const SECRET = "s3cret-shared-by-all-nodes";
const parts = { method: "POST", path: "/v1/message", nodeId: "0123456789abcdef", body: '{"a":1}' };

function request(headers: Record<string, string>, over: Partial<typeof parts> = {}) {
  const p = { ...parts, ...over };
  return { method: p.method, path: p.path, headers, body: p.body };
}

describe("request signing", () => {
  it("signs the recipient: it is reported, and cannot be changed or dropped", () => {
    const headers = signRequest(SECRET, { ...parts, to: "fedcba9876543210" });
    expect(verifyRequest(SECRET, request(headers), new NonceCache())).toMatchObject({
      ok: true,
      to: "fedcba9876543210",
    });
    const moved = { ...headers, "x-wc-to": "0000000000000000" };
    expect(verifyRequest(SECRET, request(moved), new NonceCache()).ok).toBe(false);
    const { "x-wc-to": _dropped, ...unaddressed } = headers;
    expect(verifyRequest(SECRET, request(unaddressed), new NonceCache()).ok).toBe(false);
    // Without a recipient, `to` is empty.
    expect(verifyRequest(SECRET, request(signRequest(SECRET, parts)), new NonceCache())).toMatchObject({ to: "" });
  });

  it("accepts a correctly signed request and names its sender", () => {
    const headers = signRequest(SECRET, parts);
    const r = verifyRequest(SECRET, request(headers), new NonceCache());
    expect(r).toMatchObject({ ok: true, nodeId: parts.nodeId });
  });

  it("refuses a request signed with another secret", () => {
    const headers = signRequest("another-secret-entirely", parts);
    const r = verifyRequest(SECRET, request(headers), new NonceCache());
    expect(r.ok).toBe(false);
  });

  it("refuses a tampered body, path or sender", () => {
    const headers = signRequest(SECRET, parts);
    expect(verifyRequest(SECRET, request(headers, { body: '{"a":2}' }), new NonceCache()).ok).toBe(false);
    expect(verifyRequest(SECRET, request(headers, { path: "/v1/send" }), new NonceCache()).ok).toBe(false);
    const forged = { ...headers, "x-wc-node": "fedcba9876543210" };
    expect(verifyRequest(SECRET, request(forged), new NonceCache()).ok).toBe(false);
  });

  it("refuses a replayed request", () => {
    const headers = signRequest(SECRET, parts);
    const nonces = new NonceCache();
    expect(verifyRequest(SECRET, request(headers), nonces).ok).toBe(true);
    const again = verifyRequest(SECRET, request(headers), nonces);
    expect(again).toEqual({ ok: false, reason: "replayed request" });
  });

  it("refuses a request outside the clock window", () => {
    const now = Date.now();
    const old = signRequest(SECRET, parts, now - MAX_SKEW_MS - 1000);
    expect(verifyRequest(SECRET, request(old), new NonceCache(), now).ok).toBe(false);
  });

  it("refuses a request without auth headers", () => {
    expect(verifyRequest(SECRET, request({}), new NonceCache()).ok).toBe(false);
  });

  it("does not let a bad signature use up a nonce", () => {
    const nonces = new NonceCache();
    const good = signRequest(SECRET, parts);
    const bad = { ...good, [H_SIG]: "0".repeat(64) };
    expect(verifyRequest(SECRET, request(bad), nonces).ok).toBe(false);
    expect(verifyRequest(SECRET, request(good), nonces).ok).toBe(true);
  });
});

describe("response signing", () => {
  it("binds a response to the request's nonce, status and body", () => {
    const sig = signResponse(SECRET, "nonce-1", 200, "{}");
    expect(verifyResponse(SECRET, "nonce-1", 200, "{}", sig)).toBe(true);
    expect(verifyResponse(SECRET, "nonce-2", 200, "{}", sig)).toBe(false);
    expect(verifyResponse(SECRET, "nonce-1", 500, "{}", sig)).toBe(false);
    expect(verifyResponse(SECRET, "nonce-1", 200, "{ }", sig)).toBe(false);
    expect(verifyResponse(SECRET, "nonce-1", 200, "{}", null)).toBe(false);
  });
});

describe("packet signing", () => {
  it("verifies regardless of key order and detects tampering", () => {
    const packet = signPacket(SECRET, { id: "x", port: 1 });
    expect(verifyPacket(SECRET, { port: 1, id: "x", sig: packet.sig })).toBe(true);
    expect(verifyPacket(SECRET, { ...packet, port: 2 })).toBe(false);
    expect(verifyPacket("wrong-secret-value-123", packet)).toBe(false);
  });
});

describe("generateSecret", () => {
  it("makes long, distinct secrets", () => {
    const a = generateSecret();
    expect(a.length).toBeGreaterThanOrEqual(32);
    expect(generateSecret()).not.toBe(a);
  });
});

describe("NonceCache", () => {
  it("forgets nonces after its window", () => {
    const cache = new NonceCache(1000);
    expect(cache.claim("n", 0)).toBe(true);
    expect(cache.claim("n", 500)).toBe(false);
    expect(cache.claim("n", 2000)).toBe(true);
  });
});
