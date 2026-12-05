import { describe, it, expect, afterEach } from "vitest";
import {
  type ForwardPayload,
  type NodeHandlers,
  type NodeServer,
  type SendPayload,
  NodeCallError,
  callNode,
  normalizeAddress,
  startNodeServer,
} from "../node-transport.js";
import { signRequest } from "../node-auth.js";

const SECRET = "transport-test-secret-123";
const SELF = "1111111111111111";
const PEER = "2222222222222222";

let servers: NodeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

async function serve(handlers: Partial<NodeHandlers>, secret = SECRET): Promise<NodeServer> {
  const server = await startNodeServer({
    secret,
    port: 0,
    host: "127.0.0.1",
    handlers: {
      hello: handlers.hello ?? ((): { id: string; name: string; port: number } => ({ id: PEER, name: "peer", port: 1 })),
      message: handlers.message ?? (async (): Promise<void> => {}),
      send: handlers.send ?? (async () => ({ chunks: [], imageIds: [] })),
    },
  });
  servers.push(server);
  return server;
}

const call = <T>(server: NodeServer, path: "/v1/hello" | "/v1/message" | "/v1/send", body: unknown, secret = SECRET) =>
  callNode<T>({ secret, selfId: SELF, host: "127.0.0.1", port: server.port, path, body });

describe("node transport", () => {
  it("exchanges hellos and reports the caller's address", async () => {
    let seen: { info: unknown; addr: string } | undefined;
    const server = await serve({
      hello: (info, addr) => {
        seen = { info, addr };
        return { id: PEER, name: "peer", port: 4242 };
      },
    });
    const answer = await call<{ id: string }>(server, "/v1/hello", { id: SELF, name: "me", port: 1 });
    expect(answer).toMatchObject({ id: PEER, port: 4242 });
    expect(seen?.info).toMatchObject({ id: SELF, name: "me" });
    expect(seen?.addr).toBe("127.0.0.1");
  });

  it("refuses a hello that claims to be another node than its signer", async () => {
    const server = await serve({});
    await expect(call(server, "/v1/hello", { id: PEER, name: "x", port: 1 })).rejects.toMatchObject({
      kind: "remote",
    });
  });

  it("delivers a forwarded message to the handler", async () => {
    const got: ForwardPayload[] = [];
    const server = await serve({ message: async (p) => void got.push(p) });
    const payload: ForwardPayload = {
      origin: { nodeId: SELF, nodeName: "me", userId: "u@im.wechat" },
      message: { id: "m1", text: "/ls", timestamp: 1 },
      attachments: [{ placeholder: "/a.png", name: "a.png", data: "aGk=" }],
    };
    await call(server, "/v1/message", payload);
    expect(got).toEqual([payload]);
  });

  it("refuses a message whose origin is not its signer", async () => {
    const server = await serve({});
    await expect(
      call(server, "/v1/message", {
        origin: { nodeId: PEER, nodeName: "x", userId: "u" },
        message: { id: "m", text: "hi", timestamp: 1 },
        attachments: [],
      })
    ).rejects.toBeInstanceOf(NodeCallError);
  });

  it("relays a send and returns what was sent", async () => {
    const got: SendPayload[] = [];
    const server = await serve({
      send: async (p) => {
        got.push(p);
        return { chunks: [{ text: "[b] hi", messageId: "w1" }], imageIds: [] };
      },
    });
    const result = await call<{ chunks: unknown[] }>(server, "/v1/send", {
      toUserId: "u@im.wechat",
      from: { nodeId: SELF, nodeName: "b" },
      text: "hi",
    });
    expect(result.chunks).toEqual([{ text: "[b] hi", messageId: "w1" }]);
    expect(got[0]?.text).toBe("hi");
  });

  it("fails authentication between nodes with different secrets", async () => {
    const server = await serve({}, "a-completely-different-secret");
    await expect(call(server, "/v1/hello", { id: SELF, name: "me", port: 1 })).rejects.toMatchObject({
      kind: "auth",
    });
  });

  it("refuses unsigned and replayed requests at the server", async () => {
    const server = await serve({});
    const body = JSON.stringify({ id: SELF, name: "me", port: 1 });
    const url = `http://127.0.0.1:${server.port}/v1/hello`;
    const unsigned = await fetch(url, { method: "POST", body });
    expect(unsigned.status).toBe(401);
    const headers = signRequest(SECRET, { method: "POST", path: "/v1/hello", nodeId: SELF, body });
    expect((await fetch(url, { method: "POST", body, headers })).status).toBe(200);
    expect((await fetch(url, { method: "POST", body, headers })).status).toBe(401);
  });

  it("reports an unreachable node", async () => {
    const server = await serve({});
    const port = server.port;
    await server.close();
    servers = [];
    await expect(
      callNode({ secret: SECRET, selfId: SELF, host: "127.0.0.1", port, path: "/v1/hello", body: {} })
    ).rejects.toMatchObject({ kind: "unreachable" });
  });

  it("surfaces handler errors as remote errors", async () => {
    const server = await serve({
      message: async () => {
        throw new Error("unknown node 1111111111111111: say hello first");
      },
    });
    await expect(
      call(server, "/v1/message", {
        origin: { nodeId: SELF, nodeName: "me", userId: "u" },
        message: { id: "m", text: "hi", timestamp: 1 },
        attachments: [],
      })
    ).rejects.toMatchObject({ kind: "remote", message: expect.stringContaining("unknown node") });
  });

  it("normalizes IPv4-mapped addresses", () => {
    expect(normalizeAddress("::ffff:192.168.1.5")).toBe("192.168.1.5");
    expect(normalizeAddress("::1")).toBe("::1");
    expect(normalizeAddress(undefined)).toBe("");
  });
});
