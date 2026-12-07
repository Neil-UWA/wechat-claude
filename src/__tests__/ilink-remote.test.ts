// Sends to a remote user (a message forwarded from another node) go back to
// that node, never to this node's WeChat.

import { describe, it, expect, vi, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "wc-ilink-remote-"));
vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return { ...actual, default: { ...actual.default, homedir: () => testHome }, homedir: () => testHome };
});

const { ILinkClient } = await import("../ilink.js");
const { encodeRemoteUser } = await import("../remote-user.js");
type RelayContent = import("../node-relay.js").RelayContent;

afterAll(() => fs.rmSync(testHome, { recursive: true, force: true }));

const REMOTE = encodeRemoteUser("0123456789abcdef", "u@im.wechat");

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
});

describe("ILinkClient sending to a remote user", () => {
  it("relays text and reports each chunk, without touching WeChat or needing a login", async () => {
    const client = new ILinkClient();
    const calls: [string, RelayContent][] = [];
    client.remoteSender = async (address, content) => {
      calls.push([address, content]);
      return { chunks: [{ text: "[b] hi", messageId: "w1" }], imageIds: [] };
    };
    const seen: unknown[] = [];
    const chunks = await client.sendText(REMOTE, "hi", (c) => seen.push(c));
    expect(calls).toEqual([[REMOTE, { text: "hi" }]]);
    expect(chunks).toEqual([{ text: "[b] hi", messageId: "w1" }]);
    expect(seen).toEqual(chunks);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("relays images and returns every message id", async () => {
    const client = new ILinkClient();
    client.remoteSender = async (_address, content) => {
      expect(content).toEqual({ imagePath: "/tmp/x.png", caption: "cap" });
      return { chunks: [{ text: "[b] cap", messageId: "c1" }], imageIds: ["i1"] };
    };
    expect(await client.sendImage(REMOTE, "/tmp/x.png", "cap")).toEqual(["c1", "i1"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("surfaces a relay failure to the caller", async () => {
    const client = new ILinkClient();
    client.remoteSender = async () => {
      throw new Error("node unreachable");
    };
    await expect(client.sendText(REMOTE, "hi")).rejects.toThrow("node unreachable");
  });

  it("sends no typing indicator for a remote user", async () => {
    const client = new ILinkClient();
    await expect(client.sendTyping(REMOTE, true)).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("by default refuses to relay when multi-node is not configured", async () => {
    const client = new ILinkClient();
    await expect(client.sendText(REMOTE, "hi")).rejects.toThrow(/multi-node is not enabled/);
  });
});
