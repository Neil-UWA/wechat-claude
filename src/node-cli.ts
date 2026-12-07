// `wechat-claude node …`: set this machine up as one of several nodes.
//
//   node init              make a shared secret (first machine) and enable
//   node secret <secret>   use the secret made on another machine
//   node name <name>       how this machine is shown in /node
//   node port <port>       TCP port for node-to-node requests
//   node discovery on|off  LAN discovery
//   node advertise <host>  the address other nodes should call this one on
//   node bind <host>|all   listen on one local address only
//   node add <host[:port]> add a node on another network
//   node rm <n|name>       forget a node
//   node list              this node and the nodes it knows
//   node off | on          take part, or not

import { CONFIG_FILE } from "./paths.js";
import { MIN_SECRET_LENGTH, generateSecret } from "./node-auth.js";
import { type NodeConfig, readNodeConfig, updateNodeConfig } from "./node-config.js";
import { NodeRegistry, isOnline } from "./node-registry.js";
import { NodeService, parseNodeAddress } from "./node-service.js";

export type NodeCliEnv = {
  out(s: string): void;
  configFile?: string;
  registry?: NodeRegistry;
};

const RESTART = "Restart the daemon to apply: wechat-claude daemon restart";

export function nodeCliUsage(): string {
  return [
    "Usage: wechat-claude node <command>",
    "  init                  generate a shared secret and enable this node",
    "  secret <secret>       join: use the secret generated on another node",
    "  name <name>           this node's name in /node",
    "  port <port>           TCP port for node-to-node requests (default 47321)",
    "  discovery on|off      find nodes on the same LAN (default on)",
    "  advertise <host>      address other nodes should use to reach this one",
    "  bind <host>|all       listen only on this local address (default all)",
    "  add <host[:port]>     add a node on another network",
    "  rm <number|name>      forget a node",
    "  list                  show this node and the nodes it knows",
    "  on | off              enable or disable multi-node on this machine",
  ].join("\n");
}

// For one call to another node (a hello, a goodbye): never started, so no
// server and no discovery; its registry calls create this node's id.
function cliService(config: NodeConfig, registry: NodeRegistry): NodeService {
  return new NodeService({
    config,
    registry,
    routeLocal: () => undefined,
    sendText: () => Promise.reject(new Error("not available from the CLI")),
    sendImage: () => Promise.reject(new Error("not available from the CLI")),
    mediaDir: "",
  });
}

export async function runNodeCli(args: string[], env: NodeCliEnv): Promise<number> {
  const { out } = env;
  const file = env.configFile ?? CONFIG_FILE;
  const registry = env.registry ?? new NodeRegistry();
  const [sub, arg] = args;
  const save = (patch: Record<string, unknown>): boolean => {
    if (updateNodeConfig(patch, file)) return true;
    out(`Could not write ${file} (is it valid JSON?)`);
    return false;
  };

  switch (sub) {
    case "init": {
      const existing = readNodeConfig(file);
      if (existing.secret.length >= MIN_SECRET_LENGTH && arg !== "--force") {
        out("This node already has a secret. Its value:");
        out(`  ${existing.secret}`);
        out("(Use `wechat-claude node init --force` to replace it — every node then needs the new one.)");
        return 0;
      }
      const secret = generateSecret();
      if (!save({ secret, enabled: true })) return 1;
      out("Multi-node enabled. Shared secret:");
      out(`  ${secret}`);
      out("");
      out("On each other machine run:");
      out(`  wechat-claude node secret ${secret}`);
      out("Keep it private: anyone with it can send commands to your nodes.");
      out(RESTART);
      return 0;
    }
    case "secret": {
      if (!arg) {
        out("Usage: wechat-claude node secret <secret>");
        return 1;
      }
      if (arg.length < MIN_SECRET_LENGTH) {
        out(`The secret must be at least ${MIN_SECRET_LENGTH} characters.`);
        return 1;
      }
      if (!save({ secret: arg, enabled: true })) return 1;
      out("Secret saved; multi-node enabled.");
      out(RESTART);
      return 0;
    }
    case "name": {
      const name = args.slice(1).join(" ").trim();
      if (!name) {
        out("Usage: wechat-claude node name <name>");
        return 1;
      }
      if (!save({ name })) return 1;
      out(`Node name set to "${name}".`);
      out(RESTART);
      return 0;
    }
    case "port": {
      const port = Number(arg);
      if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
        out("Usage: wechat-claude node port <1-65535>");
        return 1;
      }
      if (!save({ port })) return 1;
      out(`Node port set to ${port}.`);
      out(RESTART);
      return 0;
    }
    case "discovery": {
      if (arg !== "on" && arg !== "off") {
        out("Usage: wechat-claude node discovery on|off");
        return 1;
      }
      if (!save({ discovery: arg === "on" })) return 1;
      out(`LAN discovery ${arg}.`);
      out(RESTART);
      return 0;
    }
    case "advertise": {
      if (!arg) {
        out("Usage: wechat-claude node advertise <host>   (or `none` to clear)");
        return 1;
      }
      if (!save({ advertiseHost: arg === "none" ? undefined : arg })) return 1;
      out(arg === "none" ? "Advertised host cleared." : `Other nodes will call this one at ${arg}.`);
      out(RESTART);
      return 0;
    }
    case "bind": {
      if (!arg) {
        out("Usage: wechat-claude node bind <local address>   (or `all` for every interface)");
        return 1;
      }
      if (!save({ bindHost: arg === "all" ? undefined : arg })) return 1;
      out(arg === "all" ? "Listening on every interface." : `Listening on ${arg} only.`);
      out(RESTART);
      return 0;
    }
    case "on":
    case "off": {
      if (!save({ enabled: sub === "on" })) return 1;
      out(`Multi-node ${sub === "on" ? "enabled" : "disabled"}.`);
      out(RESTART);
      return 0;
    }
    case "add": {
      const config = readNodeConfig(file);
      if (!config.enabled) {
        out("Multi-node is not enabled here. Run `wechat-claude node init` or `node secret <secret>` first.");
        return 1;
      }
      if (!arg || !parseNodeAddress(arg, config.port)) {
        out("Usage: wechat-claude node add <host[:port]>");
        return 1;
      }
      try {
        const peer = await cliService(config, registry).addPeer(arg);
        out(`Added node ${registry.numberOf(peer.id)}. ${peer.name} (${peer.host}:${peer.port}).`);
        return 0;
      } catch (err) {
        out(`Could not add ${arg}: ${err instanceof Error ? err.message : String(err)}`);
        out("Check that its daemon is running, the port is reachable, and both use the same secret.");
        return 1;
      }
    }
    case "rm":
    case "remove": {
      if (!arg) {
        out("Usage: wechat-claude node rm <number|name>");
        return 1;
      }
      const peer = registry.find(arg);
      if (!peer) {
        out(`No node "${arg}".`);
        return 1;
      }
      // On both sides: the other node is told to forget this one.
      await cliService(readNodeConfig(file), registry).removePeer(peer);
      out(`Removed node ${peer.name}.`);
      return 0;
    }
    case "list":
    case "ls":
    case "status":
    case undefined: {
      const config = readNodeConfig(file);
      out(`This node:  ${config.name} (${registry.selfId()})`);
      out(
        `Multi-node: ${config.enabled ? "enabled" : `disabled (${config.disabledReason ?? "off"})`}` +
          ` · port ${config.port} · LAN discovery ${config.discovery ? `on (UDP ${config.discoveryPort})` : "off"}` +
          (config.bindHost ? ` · bound to ${config.bindHost}` : "") +
          (config.advertiseHost ? ` · advertised as ${config.advertiseHost}` : "")
      );
      const peers = registry.list();
      if (peers.length === 0) {
        out("No other nodes known yet.");
        return 0;
      }
      out("");
      peers.forEach((p, i) => {
        const state = isOnline(p) ? "online" : `offline${p.lastError ? ` (${p.lastError})` : ""}`;
        out(`  ${i + 1}. ${p.name}  ${p.host}:${p.port}  ${state}  [${p.source}]`);
      });
      return 0;
    }
    case "help":
    case "--help":
    case "-h":
      out(nodeCliUsage());
      return 0;
    default:
      out(nodeCliUsage());
      return 1;
  }
}
