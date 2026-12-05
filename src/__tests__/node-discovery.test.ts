import { describe, it, expect, afterEach } from "vitest";
import {
  type Candidate,
  NodeDiscovery,
  broadcastTargets,
  decodeAnnouncement,
  directedBroadcast,
  encodeAnnouncement,
} from "../node-discovery.js";
import { MAX_SKEW_MS } from "../node-auth.js";

const SECRET = "discovery-test-secret-1";
const A = { id: "aaaaaaaaaaaaaaaa", name: "a", port: 1111 };
const B = { id: "bbbbbbbbbbbbbbbb", name: "b", port: 2222 };

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

let running: NodeDiscovery[] = [];
afterEach(async () => {
  await Promise.all(running.map((d) => d.stop()));
  running = [];
});

describe("announcements", () => {
  it("round-trips a signed announcement", () => {
    const packet = encodeAnnouncement(SECRET, A);
    expect(decodeAnnouncement(SECRET, packet)).toEqual(A);
  });

  it("ignores announcements with another secret, stale ones, and junk", () => {
    expect(decodeAnnouncement("not-the-same-secret-x", encodeAnnouncement(SECRET, A))).toBeUndefined();
    const now = Date.now();
    const stale = encodeAnnouncement(SECRET, A, now - MAX_SKEW_MS - 1000);
    expect(decodeAnnouncement(SECRET, stale, now)).toBeUndefined();
    expect(decodeAnnouncement(SECRET, Buffer.from("hello"))).toBeUndefined();
    expect(decodeAnnouncement(SECRET, Buffer.from(JSON.stringify({ t: "other" })))).toBeUndefined();
  });

  it("ignores a tampered announcement", () => {
    const packet = JSON.parse(encodeAnnouncement(SECRET, A).toString());
    packet.port = 9999;
    expect(decodeAnnouncement(SECRET, Buffer.from(JSON.stringify(packet)))).toBeUndefined();
  });
});

describe("broadcast addresses", () => {
  it("computes a subnet's directed broadcast", () => {
    expect(directedBroadcast("192.168.1.37", "255.255.255.0")).toBe("192.168.1.255");
    expect(directedBroadcast("10.1.2.3", "255.255.0.0")).toBe("10.1.255.255");
    expect(directedBroadcast("bad", "255.0.0.0")).toBeUndefined();
  });

  it("targets the limited broadcast plus each external IPv4 interface", () => {
    const targets = broadcastTargets(47322, {
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", internal: true, mac: "", cidr: null }],
      en0: [
        { address: "192.168.1.37", netmask: "255.255.255.0", family: "IPv4", internal: false, mac: "", cidr: null },
        { address: "fe80::1", netmask: "ffff::", family: "IPv6", internal: false, mac: "", cidr: null, scopeid: 0 },
      ],
    });
    expect(targets).toEqual([
      { host: "255.255.255.255", port: 47322 },
      { host: "192.168.1.255", port: 47322 },
    ]);
  });
});

describe("NodeDiscovery on the network", () => {
  it("two nodes on the same network hear each other", async () => {
    const heardByA: Candidate[] = [];
    const heardByB: Candidate[] = [];
    const a = new NodeDiscovery({
      secret: SECRET,
      listenPort: 0,
      self: () => A,
      targets: () => [{ host: "127.0.0.1", port: b.port ?? 0 }],
      onCandidate: (c) => heardByA.push(c),
    });
    const b = new NodeDiscovery({
      secret: SECRET,
      listenPort: 0,
      self: () => B,
      targets: () => [{ host: "127.0.0.1", port: a.port ?? 0 }],
      onCandidate: (c) => heardByB.push(c),
    });
    running.push(a, b);
    await a.start();
    await b.start(); // announces to a on start
    a.announce();
    await waitFor(() => heardByA.length > 0 && heardByB.length > 0);
    expect(heardByA[0]).toEqual({ ...B, host: "127.0.0.1" });
    expect(heardByB[0]).toEqual({ ...A, host: "127.0.0.1" });
  });

  it("skips invalid targets instead of throwing", async () => {
    const d = new NodeDiscovery({
      secret: SECRET,
      listenPort: 0,
      self: () => A,
      targets: () => [{ host: "127.0.0.1", port: 0 }, { host: "127.0.0.1", port: 70000 }],
      onCandidate: () => undefined,
    });
    running.push(d);
    await d.start();
    expect(() => d.announce()).not.toThrow();
  });

  it("does not hear nodes with another secret, nor itself", async () => {
    const heard: Candidate[] = [];
    const listener = new NodeDiscovery({
      secret: SECRET,
      listenPort: 0,
      self: () => A,
      targets: () => [{ host: "127.0.0.1", port: listener.port ?? 0 }],
      onCandidate: (c) => heard.push(c),
    });
    running.push(listener);
    await listener.start();
    listener.announce(); // to itself
    const stranger = new NodeDiscovery({
      secret: "a-different-secret-xx",
      listenPort: 0,
      self: () => B,
      targets: () => [{ host: "127.0.0.1", port: listener.port ?? 0 }],
      onCandidate: () => undefined,
    });
    running.push(stranger);
    await stranger.start();
    await new Promise((r) => setTimeout(r, 200));
    expect(heard).toEqual([]);
  });
});
