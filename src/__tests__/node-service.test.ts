// Multi-node, end to end: real nodes (HTTP + UDP on loopback) in one process,
// each with its own registry, its WeChat faked by recording what it sends.

import { describe, it, expect, vi, afterEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "wc-node-service-"));
vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return { ...actual, default: { ...actual.default, homedir: () => testHome }, homedir: () => testHome };
});

const { NodeService, parseNodeCommand, parseNodeAddress, isNodeCommand } = await import("../node-service.js");
const { NodeRegistry } = await import("../node-registry.js");
const { ILinkClient } = await import("../ilink.js");
const { encodeRemoteUser, decodeRemoteUser } = await import("../remote-user.js");
type PendingMessage = import("../types.js").PendingMessage;
type Target = import("../node-discovery.js").Target;
type NodeServiceT = InstanceType<typeof NodeService>;
type NodeRegistryT = InstanceType<typeof NodeRegistry>;

afterAll(() => fs.rmSync(testHome, { recursive: true, force: true }));

const SECRET = "node-service-test-secret";
const USER = "user-1@im.wechat";

type TestNode = {
  name: string;
  dir: string;
  service: NodeServiceT;
  registry: NodeRegistryT;
  routed: PendingMessage[];
  sent: { userId: string; text: string }[];
  images: { userId: string; bytes: Buffer; file: string }[];
  targets: Target[];
  onRoute: (msg: PendingMessage) => void | Promise<void>;
};

let nodes: TestNode[] = [];
afterEach(async () => {
  await Promise.all(nodes.map((n) => n.service.stop()));
  nodes = [];
});

async function makeNode(
  name: string,
  opts: { discovery?: boolean; secret?: string; start?: boolean; port?: number; spoolWaitMs?: number } = {}
): Promise<TestNode> {
  const dir = fs.mkdtempSync(path.join(testHome, `${name}-`));
  const registry = new NodeRegistry(path.join(dir, "nodes.json"));
  const node: TestNode = {
    name,
    dir,
    registry,
    routed: [],
    sent: [],
    images: [],
    targets: [],
    onRoute: () => undefined,
    service: undefined as unknown as NodeServiceT,
  };
  node.service = new NodeService({
    config: {
      enabled: true,
      secret: opts.secret ?? SECRET,
      name,
      port: opts.port ?? 0,
      discoveryPort: 0,
      discovery: opts.discovery ?? false,
    },
    registry,
    routeLocal: (msg) => {
      node.routed.push(msg);
      return node.onRoute(msg);
    },
    sendText: async (userId, text) => {
      node.sent.push({ userId, text });
      return [{ text, messageId: `${name}-msg-${node.sent.length}` }];
    },
    sendImage: async (userId, file) => {
      node.images.push({ userId, bytes: fs.readFileSync(file), file });
      return [`${name}-img-${node.images.length}`];
    },
    mediaDir: path.join(dir, "media"),
    spoolDir: path.join(dir, "spool"),
    spoolWaitMs: opts.spoolWaitMs,
    lang: () => "en",
    listenHost: "127.0.0.1",
    discoveryTargets: () => node.targets,
    heartbeatMs: 3_600_000,
  });
  nodes.push(node);
  if (opts.start !== false) await node.service.start();
  return node;
}

function msg(text: string, over: Partial<PendingMessage> = {}): PendingMessage {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    fromUserId: USER,
    text,
    contextToken: "ctx",
    timestamp: Date.now(),
    rawItems: [],
    ...over,
  };
}

async function waitFor(cond: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const lastSent = (n: TestNode): string => n.sent[n.sent.length - 1]?.text ?? "";

// Two nodes that know each other through a manual add, the user on `a`
// controlling `b`.
async function controlled(): Promise<{ a: TestNode; b: TestNode }> {
  const a = await makeNode("alpha");
  const b = await makeNode("beta");
  await a.service.handleIncoming(msg(`/node add 127.0.0.1:${b.service.port}`));
  await a.service.handleIncoming(msg("/node 1"));
  expect(lastSent(a)).toContain("Now controlling node 1. beta");
  return { a, b };
}

// ---------------------------------------------------------------------------

describe("parsing", () => {
  it("parses /node commands", () => {
    expect(parseNodeCommand("/node")).toEqual({ kind: "list" });
    expect(parseNodeCommand("/nodes")).toEqual({ kind: "list" });
    expect(parseNodeCommand("/node ls")).toEqual({ kind: "list" });
    expect(parseNodeCommand("/node help")).toEqual({ kind: "help" });
    expect(parseNodeCommand("/node local")).toEqual({ kind: "local" });
    expect(parseNodeCommand("/node 0")).toEqual({ kind: "local" });
    expect(parseNodeCommand("/node 本机")).toEqual({ kind: "local" });
    expect(parseNodeCommand("/node add 1.2.3.4:5")).toEqual({ kind: "add", addr: "1.2.3.4:5" });
    expect(parseNodeCommand("/node add")).toEqual({ kind: "add", addr: undefined });
    expect(parseNodeCommand("/node rm 2")).toEqual({ kind: "remove", selector: "2" });
    expect(parseNodeCommand("/node 2")).toEqual({ kind: "use", selector: "2" });
    expect(parseNodeCommand("/node office")).toEqual({ kind: "use", selector: "office" });
  });

  it("leaves other messages alone", () => {
    expect(isNodeCommand("/nodejs is great")).toBe(false);
    expect(isNodeCommand("/ls")).toBe(false);
    expect(isNodeCommand("hello /node")).toBe(false);
  });

  it("parses node addresses", () => {
    expect(parseNodeAddress("1.2.3.4", 47321)).toEqual({ host: "1.2.3.4", port: 47321 });
    expect(parseNodeAddress("1.2.3.4:9000", 47321)).toEqual({ host: "1.2.3.4", port: 9000 });
    expect(parseNodeAddress("host.example.com:1", 47321)).toEqual({ host: "host.example.com", port: 1 });
    expect(parseNodeAddress("[::1]:9000", 47321)).toEqual({ host: "::1", port: 9000 });
    expect(parseNodeAddress("fe80::1", 47321)).toEqual({ host: "fe80::1", port: 47321 });
    expect(parseNodeAddress("http://1.2.3.4:9/", 47321)).toEqual({ host: "1.2.3.4", port: 9 });
    expect(parseNodeAddress("1.2.3.4:99999", 47321)).toBeUndefined();
    expect(parseNodeAddress("bad host", 47321)).toBeUndefined();
    expect(parseNodeAddress("", 47321)).toBeUndefined();
  });
});

describe("1. discovery on the same network", () => {
  it("nodes on one LAN find and verify each other", async () => {
    const a = await makeNode("alpha", { discovery: true });
    const b = await makeNode("beta", { discovery: true });
    a.targets = [{ host: "127.0.0.1", port: b.service.discoveryPort ?? 0 }];
    b.targets = [{ host: "127.0.0.1", port: a.service.discoveryPort ?? 0 }];
    a.service.announceNow();
    b.service.announceNow();
    // Whichever verifies first introduces itself to the other (inbound); each
    // still checks what it heard on the LAN, and ends up with a LAN peer.
    const lan = (n: TestNode): boolean => n.registry.list().length === 1 && n.registry.list()[0]?.source === "lan";
    await waitFor(() => lan(a) && lan(b));
    expect(a.registry.list()[0]).toMatchObject({
      id: b.service.id,
      name: "beta",
      host: "127.0.0.1",
      port: b.service.port,
      source: "lan",
    });
    expect(b.registry.get(a.service.id)?.name).toBe("alpha");

    await a.service.handleIncoming(msg("/node"));
    expect(lastSent(a)).toContain("1. beta");
    expect(lastSent(a)).toContain("online");
    expect(lastSent(a)).toContain("found on LAN");
  });

  it("a node that introduced itself is shown as found on the LAN once heard there", async () => {
    const a = await makeNode("alpha", { discovery: true });
    const b = await makeNode("beta", { discovery: true });
    await b.service.addPeer(`127.0.0.1:${a.service.port}`);
    expect(a.registry.get(b.service.id)?.source).toBe("inbound");
    b.targets = [{ host: "127.0.0.1", port: a.service.discoveryPort ?? 0 }];
    b.service.announceNow();
    await waitFor(() => a.registry.get(b.service.id)?.source === "lan");
  });

  it("does not take in a node with another secret", async () => {
    const a = await makeNode("alpha", { discovery: true });
    const c = await makeNode("stranger", { discovery: true, secret: "some-other-secret-value" });
    a.targets = [{ host: "127.0.0.1", port: c.service.discoveryPort ?? 0 }];
    c.targets = [{ host: "127.0.0.1", port: a.service.discoveryPort ?? 0 }];
    a.service.announceNow();
    c.service.announceNow();
    await new Promise((r) => setTimeout(r, 300));
    expect(a.registry.list()).toEqual([]);
    expect(c.registry.list()).toEqual([]);
  });
});

describe("removing a node", () => {
  it("removes it on both sides, and it stays removed until added again", async () => {
    const { a, b } = await controlled();
    await a.service.handleIncoming(msg("/node rm beta"));
    expect(lastSent(a)).toContain("Removed node beta; it removes this node too.");
    expect(a.registry.list()).toEqual([]);
    expect(b.registry.get(a.service.id)).toBeUndefined();

    // b cannot add it back, nor sneak back in with a hello.
    await expect(b.service.addPeer(`127.0.0.1:${a.service.port}`)).rejects.toThrow("removed by that node");
    expect(a.registry.list()).toEqual([]);

    // Adding it by hand on the removing side brings it back on both.
    await a.service.handleIncoming(msg(`/node add 127.0.0.1:${b.service.port}`));
    expect(a.registry.get(b.service.id)?.source).toBe("manual");
    expect(b.registry.get(a.service.id)).toBeDefined();
  });

  it("a node that missed the goodbye forgets the remover at its next contact", async () => {
    const { a, b } = await controlled();
    const known = b.registry.get(a.service.id);
    await a.service.handleIncoming(msg("/node rm 1"));
    // As if the goodbye never arrived (b was offline, or cannot be called).
    if (known) b.registry.upsert(known);
    await b.service.checkPeers();
    expect(b.registry.get(a.service.id)).toBeUndefined();
  });

  it("does not rediscover a removed node on the LAN", async () => {
    const a = await makeNode("alpha", { discovery: true });
    const b = await makeNode("beta", { discovery: true });
    a.targets = [{ host: "127.0.0.1", port: b.service.discoveryPort ?? 0 }];
    b.targets = [{ host: "127.0.0.1", port: a.service.discoveryPort ?? 0 }];
    a.service.announceNow();
    b.service.announceNow();
    await waitFor(() => a.registry.list().length === 1 && b.registry.list().length === 1);
    await a.service.handleIncoming(msg("/node rm beta"));
    a.service.announceNow();
    b.service.announceNow();
    await new Promise((r) => setTimeout(r, 400));
    expect(a.registry.list()).toEqual([]);
    expect(b.registry.list()).toEqual([]);
  });
});

describe("2. adding a node by address", () => {
  it("/node add registers both sides", async () => {
    const a = await makeNode("alpha");
    const b = await makeNode("beta");
    expect(await a.service.handleIncoming(msg(`/node add 127.0.0.1:${b.service.port}`))).toBe(true);
    expect(lastSent(a)).toContain("Added node 1. beta");
    expect(a.registry.list()[0]).toMatchObject({ id: b.service.id, source: "manual" });
    expect(b.registry.list()[0]).toMatchObject({ id: a.service.id, source: "inbound", port: a.service.port });
  });

  it("reports an unreachable address", async () => {
    const a = await makeNode("alpha");
    const b = await makeNode("beta");
    const port = b.service.port;
    await b.service.stop();
    await a.service.handleIncoming(msg(`/node add 127.0.0.1:${port}`));
    expect(lastSent(a)).toContain("Couldn't add 127.0.0.1");
    expect(a.registry.list()).toEqual([]);
  });

  it("reports a secret mismatch", async () => {
    const a = await makeNode("alpha");
    const c = await makeNode("stranger", { secret: "some-other-secret-value" });
    await a.service.handleIncoming(msg(`/node add 127.0.0.1:${c.service.port}`));
    expect(lastSent(a)).toContain("authentication failed");
    expect(a.registry.list()).toEqual([]);
  });

  it("refuses its own address", async () => {
    const a = await makeNode("alpha");
    await a.service.handleIncoming(msg(`/node add 127.0.0.1:${a.service.port}`));
    expect(lastSent(a)).toContain("this machine's own address");
  });

  it("shows usage for a bad address", async () => {
    const a = await makeNode("alpha");
    await a.service.handleIncoming(msg("/node add"));
    expect(lastSent(a)).toContain("Usage: /node add");
    await a.service.handleIncoming(msg("/node add not valid!"));
    expect(lastSent(a)).toContain("Usage: /node add");
  });

  it("the heartbeat marks a node that went away as offline", async () => {
    const { a, b } = await controlled();
    await b.service.stop();
    await a.service.checkPeers();
    expect(a.registry.list()[0]?.lastError).toBeTruthy();
  });
});

describe("3. controlling another node", () => {
  it("lists nodes with the controlled one marked", async () => {
    const { a } = await controlled();
    await a.service.handleIncoming(msg("/node"));
    const text = lastSent(a);
    expect(text).toContain("0. alpha (this machine)");
    expect(text).toContain("👉 1. beta");
    expect(text).toContain("Controlling: 1. beta");
  });

  it("forwards every message and command to the controlled node, as a remote user", async () => {
    const { a, b } = await controlled();
    for (const text of ["/ls", "/run fix the bug", "hello there"]) {
      expect(await a.service.handleIncoming(msg(text))).toBe(true);
    }
    await waitFor(() => b.routed.length === 3);
    expect(b.routed.map((m) => m.text)).toEqual(["/ls", "/run fix the bug", "hello there"]);
    for (const m of b.routed) {
      expect(decodeRemoteUser(m.fromUserId)).toEqual({ nodeId: a.service.id, userId: USER });
    }
  });

  it("brings the controlled node's answer back to WeChat on the origin node, tagged", async () => {
    const { a, b } = await controlled();
    // What b's daemon does: answer through ILinkClient, which relays sends to
    // remote users back to their node.
    const client = new ILinkClient();
    client.remoteSender = (address, content) => b.service.relay(address, content);
    b.onRoute = async (m) => {
      await client.sendText(m.fromUserId, `done: ${m.text}`);
    };
    await a.service.handleIncoming(msg("/ls"));
    await waitFor(() => a.sent.some((s) => s.text.includes("done: /ls")));
    const reply = a.sent.find((s) => s.text.includes("done: /ls"));
    expect(reply).toEqual({ userId: USER, text: "[beta] done: /ls" });
    // Nothing went to b's own WeChat.
    expect(b.sent).toEqual([]);
  });

  it("returns the origin's message ids, so a quote of the reply can be routed", async () => {
    const { a, b } = await controlled();
    const address = encodeRemoteUser(a.service.id, USER);
    const result = await b.service.relay(address, { text: "report" });
    expect(result.chunks).toEqual([{ text: "[beta] report", messageId: expect.stringMatching(/^alpha-msg-/) }]);
  });

  it("relays images both ways", async () => {
    const { a, b } = await controlled();
    const photo = path.join(a.dir, "photo.png");
    fs.writeFileSync(photo, Buffer.from("PNGDATA"));
    await a.service.handleIncoming(msg(`[image: ${photo}] what is this?`), [photo]);
    await waitFor(() => b.routed.length === 1);
    const routed = b.routed[0];
    const local = /\[image: (.+?)\]/.exec(routed?.text ?? "")?.[1] ?? "";
    expect(local).not.toBe(photo);
    expect(local.startsWith(path.join(b.dir, "media"))).toBe(true);
    expect(fs.readFileSync(local, "utf-8")).toBe("PNGDATA");

    const chart = path.join(b.dir, "chart.png");
    fs.writeFileSync(chart, Buffer.from("CHART"));
    const ids = await b.service.relay(routed?.fromUserId ?? "", { imagePath: chart, caption: "the chart" });
    expect(ids.imageIds).toEqual(["alpha-img-1"]);
    expect(a.images[0]).toMatchObject({ userId: USER, bytes: Buffer.from("CHART") });
    expect(lastSent(a)).toBe("[beta] the chart");
  });

  it("forwards large attachments, up to one request's budget", async () => {
    const { a, b } = await controlled();
    const MiB = 1024 * 1024;
    // 25 MiB is ~33 MiB in base64: over the old 25 MiB request limit.
    const big = path.join(a.dir, "big.png");
    const extra = path.join(a.dir, "extra.png");
    fs.writeFileSync(big, Buffer.alloc(25 * MiB, 1));
    fs.writeFileSync(extra, Buffer.alloc(20 * MiB, 2)); // 45 MiB together: over the budget
    await a.service.handleIncoming(msg(`[image: ${big}] [image: ${extra}] compare`), [big, extra]);
    await waitFor(() => b.routed.length === 1, 20_000);
    const [first, second] = [...(b.routed[0]?.text ?? "").matchAll(/\[image: (.+?)\]/g)].map((m) => m[1] ?? "");
    expect(first?.startsWith(path.join(b.dir, "media"))).toBe(true);
    expect(fs.statSync(first ?? "").size).toBe(25 * MiB);
    // The one that did not fit stays behind, still named by its origin path.
    expect(second).toBe(extra);
  }, 30_000);

  it("keeps simultaneous image replies apart", async () => {
    const { a, b } = await controlled();
    await a.service.handleIncoming(msg("draw two"));
    await waitFor(() => b.routed.length === 1);
    const to = b.routed[0]?.fromUserId ?? "";
    const one = path.join(b.dir, "one.png");
    const two = path.join(b.dir, "two.png");
    fs.writeFileSync(one, "ONE");
    fs.writeFileSync(two, "TWO");
    // The same millisecond for both: a time-based temp name would collide.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      await Promise.all([b.service.relay(to, { imagePath: one }), b.service.relay(to, { imagePath: two })]);
    } finally {
      now.mockRestore();
    }
    expect(a.images.map((i) => i.bytes.toString()).sort()).toEqual(["ONE", "TWO"]);
    expect(new Set(a.images.map((i) => i.file)).size).toBe(2);
  });

  it("tells the user when the controlled node cannot be reached", async () => {
    const { a, b } = await controlled();
    await b.service.stop();
    expect(await a.service.handleIncoming(msg("hello"))).toBe(true);
    expect(lastSent(a)).toContain("Couldn't forward to node beta");
    expect(a.registry.list()[0]?.lastError).toBeTruthy();
  });

  it("re-introduces itself when the controlled node has forgotten it", async () => {
    const { a, b } = await controlled();
    b.registry.remove(a.service.id);
    await a.service.handleIncoming(msg("still there?"));
    await waitFor(() => b.routed.length === 1);
    expect(b.registry.get(a.service.id)).toBeDefined();
  });

  it("forwards a message whose id WeChat sent as a number", async () => {
    const { a, b } = await controlled();
    // The ilink API's message_id is a JSON number at runtime.
    const numeric = msg("/ls", { id: 7504328304437665000 as unknown as string });
    expect(await a.service.handleIncoming(numeric)).toBe(true);
    await waitFor(() => b.routed.length === 1);
    expect(b.routed[0]).toMatchObject({ id: "7504328304437665000", text: "/ls" });
    expect(lastSent(a)).not.toContain("Couldn't forward");
  });

  it("gets replies to an origin node that accepts no incoming connections", async () => {
    const { a, b } = await controlled();
    // b can no longer call a (a managed Mac refusing connections); a still
    // calls b, and its poll collects what b could not send.
    b.registry.upsert({ id: a.service.id, name: "alpha", host: "127.0.0.1", port: 1, source: "inbound" });
    await a.service.handleIncoming(msg("/ls"));
    await waitFor(() => b.routed.length === 1);
    const to = b.routed[0]?.fromUserId ?? "";

    const text = await b.service.relay(to, { text: "3 sessions" });
    expect(lastSent(a)).toBe("[beta] 3 sessions");
    expect(text.chunks).toEqual([{ text: "[beta] 3 sessions", messageId: `alpha-msg-${a.sent.length}` }]);

    const chart = path.join(b.dir, "chart.png");
    fs.writeFileSync(chart, "CHART");
    const image = await b.service.relay(to, { imagePath: chart });
    expect(image.imageIds).toEqual(["alpha-img-1"]);
    expect(a.images[0]?.bytes.toString()).toBe("CHART");
    // Each reply was sent once, and nothing is left waiting.
    expect(a.sent.filter((s) => s.text === "[beta] 3 sessions")).toHaveLength(1);
    expect(fs.readdirSync(path.join(b.dir, "spool", a.service.id))).toEqual([]);
    // Its polls keep it online in b's list.
    expect(b.registry.get(a.service.id)?.lastSeen).toBeGreaterThan(Date.now() - 5_000);
  });

  it("fails a reply that the origin never collects, and withdraws it", async () => {
    const a = await makeNode("alpha");
    const b = await makeNode("beta", { spoolWaitMs: 300 });
    await a.service.handleIncoming(msg(`/node add 127.0.0.1:${b.service.port}`));
    await a.service.handleIncoming(msg("/node 1"));
    await a.service.handleIncoming(msg("hi"));
    await waitFor(() => b.routed.length === 1);
    await a.service.stop(); // no server, no poll
    await expect(b.service.relay(b.routed[0]?.fromUserId ?? "", { text: "late" })).rejects.toThrow(
      /did not collect the reply/
    );
    expect(fs.readdirSync(path.join(b.dir, "spool", a.service.id))).toEqual([]);
  });

  it("keeps /node commands on the origin node", async () => {
    const { a, b } = await controlled();
    await a.service.handleIncoming(msg("/node"));
    await a.service.handleIncoming(msg("/node local"));
    expect(lastSent(a)).toContain("Back on this machine, alpha");
    expect(b.routed).toEqual([]);
    // Back on local: plain messages are the daemon's again.
    expect(await a.service.handleIncoming(msg("hi"))).toBe(false);
  });

  it("does not forward a message that was itself forwarded", async () => {
    const { a } = await controlled();
    const remote = msg("loop?", { fromUserId: encodeRemoteUser("fedcba9876543210", USER) });
    expect(await a.service.handleIncoming(remote)).toBe(false);
  });

  it("falls back to this node when the controlled node was removed", async () => {
    const { a } = await controlled();
    await a.service.handleIncoming(msg("/node rm 1"));
    expect(lastSent(a)).toContain("You were controlling it");
    expect(await a.service.handleIncoming(msg("hi"))).toBe(false);
  });

  it("explains an unknown node and an already-local switch", async () => {
    const a = await makeNode("alpha");
    await a.service.handleIncoming(msg("/node 7"));
    expect(lastSent(a)).toContain(`Can't find node "7"`);
    await a.service.handleIncoming(msg("/node local"));
    expect(lastSent(a)).toContain("Already on this machine");
    await a.service.handleIncoming(msg("/node"));
    expect(lastSent(a)).toContain("No other nodes yet");
  });

  it("controls each WeChat user separately", async () => {
    const { a, b } = await controlled();
    expect(await a.service.handleIncoming(msg("mine", { fromUserId: "other@im.wechat" }))).toBe(false);
    await a.service.handleIncoming(msg("theirs"));
    await waitFor(() => b.routed.length === 1);
    expect(b.routed[0]?.text).toBe("theirs");
  });
});
