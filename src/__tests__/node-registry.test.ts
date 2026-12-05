import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FORGET_AFTER_MS, NodeRegistry, ONLINE_WINDOW_MS, isOnline } from "../node-registry.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-node-registry-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const A = "aaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbb";
const C = "cccccccccccccccc";

let file: string;
let reg: NodeRegistry;
beforeEach(() => {
  file = path.join(dir, `nodes-${Math.random().toString(36).slice(2)}.json`);
  reg = new NodeRegistry(file);
});

describe("NodeRegistry", () => {
  it("makes a node id once and keeps it", () => {
    const id = reg.selfId();
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(new NodeRegistry(file).selfId()).toBe(id);
  });

  it("adds peers and lists them oldest first", () => {
    reg.upsert({ id: B, name: "b", host: "10.0.0.2", port: 1, source: "lan" }, 200);
    reg.upsert({ id: A, name: "a", host: "10.0.0.1", port: 1, source: "manual" }, 100);
    expect(reg.list().map((p) => p.id)).toEqual([A, B]);
    expect(reg.numberOf(A)).toBe(1);
    expect(reg.numberOf(B)).toBe(2);
  });

  it("updates address and name, keeps addedAt, and keeps a manual peer manual", () => {
    reg.upsert({ id: A, name: "a", host: "10.0.0.1", port: 1, source: "manual" }, 100);
    const p = reg.upsert({ id: A, name: "a2", host: "10.0.0.9", port: 2, source: "lan" }, 500);
    expect(p).toMatchObject({ name: "a2", host: "10.0.0.9", port: 2, source: "manual", addedAt: 100, lastSeen: 500 });
  });

  it("refuses itself as a peer", () => {
    expect(() => reg.upsert({ id: reg.selfId(), name: "me", host: "x", port: 1, source: "lan" })).toThrow();
  });

  it("finds peers by number, name, address and id prefix", () => {
    reg.upsert({ id: A, name: "Office", host: "10.0.0.1", port: 47321, source: "lan" }, 1);
    reg.upsert({ id: B, name: "vps", host: "203.0.113.7", port: 9000, source: "manual" }, 2);
    expect(reg.find("1")?.id).toBe(A);
    expect(reg.find("2")?.id).toBe(B);
    expect(reg.find("3")).toBeUndefined();
    expect(reg.find("0")).toBeUndefined();
    expect(reg.find("office")?.id).toBe(A);
    expect(reg.find("203.0.113.7")?.id).toBe(B);
    expect(reg.find("203.0.113.7:9000")?.id).toBe(B);
    expect(reg.find("bbbb")?.id).toBe(B);
    expect(reg.find("nope")).toBeUndefined();
  });

  it("tracks online state, errors and touches", () => {
    const p = reg.upsert({ id: A, name: "a", host: "h", port: 1, source: "lan" }, 1000);
    expect(isOnline(p, 1000 + ONLINE_WINDOW_MS)).toBe(true);
    expect(isOnline(p, 1001 + ONLINE_WINDOW_MS)).toBe(false);
    reg.markError(A, "timeout");
    expect(reg.get(A)?.lastError).toBe("timeout");
    reg.touch(A, 5000);
    expect(reg.get(A)?.lastError).toBeUndefined();
    expect(reg.get(A)?.lastSeen).toBe(5000);
  });

  it("keeps per-user control and drops it with the peer", () => {
    reg.upsert({ id: A, name: "a", host: "h", port: 1, source: "lan" });
    reg.setControl("u1", A);
    expect(reg.getControl("u1")).toBe(A);
    expect(reg.getControl("u2")).toBeUndefined();
    expect(reg.remove(A)).toBe(true);
    expect(reg.getControl("u1")).toBeUndefined();
    expect(reg.remove(A)).toBe(false);
  });

  it("forgets silent discovered peers but not manual or controlled ones", () => {
    reg.upsert({ id: A, name: "a", host: "h", port: 1, source: "lan" }, 0);
    reg.upsert({ id: B, name: "b", host: "h", port: 2, source: "manual" }, 0);
    reg.upsert({ id: C, name: "c", host: "h", port: 3, source: "inbound" }, 0);
    reg.setControl("u", C);
    const dropped = reg.prune(FORGET_AFTER_MS + 1);
    expect(dropped.map((p) => p.id)).toEqual([A]);
    expect(reg.list().map((p) => p.id)).toEqual([B, C]);
  });

  it("survives a corrupt file", () => {
    fs.writeFileSync(file, "garbage");
    expect(reg.list()).toEqual([]);
    expect(reg.selfId()).toMatch(/^[0-9a-f]{16}$/);
  });
});
