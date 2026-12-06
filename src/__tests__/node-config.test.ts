import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_DISCOVERY_PORT,
  DEFAULT_NODE_PORT,
  parseNodeConfig,
  readNodeConfig,
  updateNodeConfig,
} from "../node-config.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-node-config-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const SECRET = "0123456789abcdefXYZ";

describe("parseNodeConfig", () => {
  it("is disabled without a secret, with defaults filled in", () => {
    const c = parseNodeConfig({});
    expect(c.enabled).toBe(false);
    expect(c.disabledReason).toBe("no-secret");
    expect(c.port).toBe(DEFAULT_NODE_PORT);
    expect(c.discoveryPort).toBe(DEFAULT_DISCOVERY_PORT);
    expect(c.discovery).toBe(true);
    expect(c.name.length).toBeGreaterThan(0);
  });

  it("is enabled with a long enough secret", () => {
    const c = parseNodeConfig({ node: { secret: SECRET, name: "office", port: 5000 } });
    expect(c).toMatchObject({ enabled: true, name: "office", port: 5000 });
  });

  it("refuses a short secret", () => {
    expect(parseNodeConfig({ node: { secret: "short" } }).disabledReason).toBe("short-secret");
  });

  it("honours enabled: false and discovery: false", () => {
    const c = parseNodeConfig({ node: { secret: SECRET, enabled: false, discovery: false } });
    expect(c.enabled).toBe(false);
    expect(c.disabledReason).toBe("off");
    expect(c.discovery).toBe(false);
  });

  it("reads the address to bind to, all interfaces when unset", () => {
    const secret = "a-long-enough-shared-secret";
    expect(parseNodeConfig({ node: { secret } }).bindHost).toBeUndefined();
    expect(parseNodeConfig({ node: { secret, bindHost: " " } }).bindHost).toBeUndefined();
    expect(parseNodeConfig({ node: { secret, bindHost: " 100.64.0.5 " } }).bindHost).toBe("100.64.0.5");
  });

  it("ignores invalid ports", () => {
    const c = parseNodeConfig({ node: { secret: SECRET, port: 70000, discoveryPort: "x" } });
    expect(c.port).toBe(DEFAULT_NODE_PORT);
    expect(c.discoveryPort).toBe(DEFAULT_DISCOVERY_PORT);
  });
});

describe("updateNodeConfig", () => {
  it("merges into the node section and keeps the rest of config.json", () => {
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, JSON.stringify({ lang: "en", repoDirs: ["/x"] }));
    expect(updateNodeConfig({ secret: SECRET, name: "a" }, file)).toBe(true);
    expect(updateNodeConfig({ name: undefined, port: 6000 }, file)).toBe(true);
    const root = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(root.lang).toBe("en");
    expect(root.repoDirs).toEqual(["/x"]);
    expect(root.node).toEqual({ secret: SECRET, port: 6000 });
    expect(readNodeConfig(file).enabled).toBe(true);
  });

  it("leaves a corrupt config file alone", () => {
    const file = path.join(dir, "bad.json");
    fs.writeFileSync(file, "{not json");
    expect(updateNodeConfig({ secret: SECRET }, file)).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe("{not json");
  });
});
