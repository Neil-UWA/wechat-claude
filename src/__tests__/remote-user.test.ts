import { describe, it, expect } from "vitest";
import {
  decodeRemoteUser,
  encodeRemoteUser,
  isNodeId,
  isRemoteUser,
} from "../remote-user.js";

const NODE = "0123456789abcdef";

describe("remote user addresses", () => {
  it("round-trips a WeChat user id through an origin node", () => {
    const addr = encodeRemoteUser(NODE, "abc@im.wechat");
    expect(addr).toBe(`node~${NODE}~abc@im.wechat`);
    expect(decodeRemoteUser(addr)).toEqual({ nodeId: NODE, userId: "abc@im.wechat" });
    expect(isRemoteUser(addr)).toBe(true);
  });

  it("does not mistake a plain WeChat id for a remote one", () => {
    expect(isRemoteUser("abc@im.wechat")).toBe(false);
    expect(decodeRemoteUser("abc@im.wechat")).toBeUndefined();
  });

  it("rejects malformed node ids", () => {
    expect(isRemoteUser("node~xyz~abc@im.wechat")).toBe(false);
    expect(isRemoteUser(`node~${NODE}~`)).toBe(false);
    expect(() => encodeRemoteUser("short", "u")).toThrow();
    expect(isNodeId(NODE)).toBe(true);
    expect(isNodeId("ABCDEF0123456789")).toBe(false);
  });

  it("refuses to nest a remote address inside another", () => {
    const addr = encodeRemoteUser(NODE, "u@im.wechat");
    expect(() => encodeRemoteUser("fedcba9876543210", addr)).toThrow();
  });

  it("stays usable as a filename part", () => {
    expect(encodeRemoteUser(NODE, "u@im.wechat")).not.toMatch(/[/\\]/);
  });
});
