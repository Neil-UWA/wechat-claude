import { describe, it, expect, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runNodeCli } from "../node-cli.js";
import { readNodeConfig } from "../node-config.js";
import { NodeRegistry } from "../node-registry.js";
import { NodeService } from "../node-service.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-node-cli-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function env(name: string) {
  const lines: string[] = [];
  const configFile = path.join(dir, `${name}-config.json`);
  const registry = new NodeRegistry(path.join(dir, `${name}-nodes.json`));
  return {
    lines,
    configFile,
    registry,
    run: (...args: string[]) => runNodeCli(args, { out: (s) => lines.push(s), configFile, registry }),
    text: () => lines.join("\n"),
  };
}

const services: NodeService[] = [];
afterEach(async () => {
  await Promise.all(services.map((s) => s.stop()));
  services.length = 0;
});

describe("wechat-claude node", () => {
  it("init makes a secret, enables the node, and prints the join command", async () => {
    const e = env("init");
    expect(await e.run("init")).toBe(0);
    const config = readNodeConfig(e.configFile);
    expect(config.enabled).toBe(true);
    expect(e.text()).toContain(`wechat-claude node secret ${config.secret}`);
    // Running it again keeps the secret.
    expect(await e.run("init")).toBe(0);
    expect(readNodeConfig(e.configFile).secret).toBe(config.secret);
    expect(await e.run("init", "--force")).toBe(0);
    expect(readNodeConfig(e.configFile).secret).not.toBe(config.secret);
  });

  it("secret joins with a given secret and refuses a short one", async () => {
    const e = env("secret");
    expect(await e.run("secret", "short")).toBe(1);
    expect(await e.run("secret", "a-long-enough-shared-secret")).toBe(0);
    expect(readNodeConfig(e.configFile)).toMatchObject({ enabled: true, secret: "a-long-enough-shared-secret" });
  });

  it("sets name, port, discovery and advertised host", async () => {
    const e = env("settings");
    expect(await e.run("name", "office", "mac")).toBe(0);
    expect(await e.run("port", "5555")).toBe(0);
    expect(await e.run("port", "nope")).toBe(1);
    expect(await e.run("discovery", "off")).toBe(0);
    expect(await e.run("advertise", "203.0.113.7")).toBe(0);
    expect(readNodeConfig(e.configFile)).toMatchObject({
      name: "office mac",
      port: 5555,
      discovery: false,
      advertiseHost: "203.0.113.7",
    });
    expect(await e.run("advertise", "none")).toBe(0);
    expect(readNodeConfig(e.configFile).advertiseHost).toBeUndefined();
    expect(await e.run("bind", "100.64.0.5")).toBe(0);
    expect(readNodeConfig(e.configFile).bindHost).toBe("100.64.0.5");
    expect(await e.run("bind", "all")).toBe(0);
    expect(readNodeConfig(e.configFile).bindHost).toBeUndefined();
    expect(await e.run("bind")).toBe(1);
  });

  it("off and on toggle the node", async () => {
    const e = env("toggle");
    await e.run("secret", "a-long-enough-shared-secret");
    await e.run("off");
    expect(readNodeConfig(e.configFile).enabled).toBe(false);
    await e.run("on");
    expect(readNodeConfig(e.configFile).enabled).toBe(true);
  });

  it("add needs multi-node enabled", async () => {
    const e = env("add-disabled");
    expect(await e.run("add", "127.0.0.1:1")).toBe(1);
    expect(e.text()).toContain("not enabled");
  });

  it("add registers a running node by address, and rm forgets it", async () => {
    const secret = "cli-shared-secret-value";
    const remote = new NodeService({
      config: { enabled: true, secret, name: "far-away", port: 0, discoveryPort: 0, discovery: false },
      registry: new NodeRegistry(path.join(dir, "remote-nodes.json")),
      routeLocal: () => undefined,
      sendText: async () => [],
      sendImage: async () => [],
      mediaDir: dir,
      listenHost: "127.0.0.1",
      heartbeatMs: 3_600_000,
    });
    services.push(remote);
    await remote.start();

    const e = env("add");
    await e.run("secret", secret);
    expect(await e.run("add", `127.0.0.1:${remote.port}`)).toBe(0);
    expect(e.text()).toContain("Added node 1. far-away");
    expect(e.registry.list()[0]?.name).toBe("far-away");

    expect(await e.run("list")).toBe(0);
    expect(e.text()).toMatch(/1\. far-away {2}127\.0\.0\.1:\d+ {2}online {2}\[manual\]/);

    const remoteRegistry = new NodeRegistry(path.join(dir, "remote-nodes.json"));
    expect(remoteRegistry.get(e.registry.selfId())).toBeDefined();
    expect(await e.run("rm", "far-away")).toBe(0);
    expect(e.registry.list()).toEqual([]);
    // The other node was told, and forgot this one too.
    expect(remoteRegistry.get(e.registry.selfId())).toBeUndefined();
    expect(await e.run("rm", "far-away")).toBe(1);
  });

  it("add reports a node it cannot reach", async () => {
    const e = env("add-fail");
    await e.run("secret", "a-long-enough-shared-secret");
    expect(await e.run("add", "127.0.0.1:1")).toBe(1);
    expect(e.text()).toContain("Could not add 127.0.0.1:1");
  });

  it("list shows the state of this node", async () => {
    const e = env("list");
    expect(await e.run()).toBe(0);
    expect(e.text()).toContain("disabled (no-secret)");
    expect(e.text()).toContain("No other nodes known yet.");
  });

  it("prints usage for help and unknown commands", async () => {
    const e = env("help");
    expect(await e.run("help")).toBe(0);
    expect(await e.run("bogus")).toBe(1);
    expect(e.text()).toContain("Usage: wechat-claude node <command>");
  });
});
