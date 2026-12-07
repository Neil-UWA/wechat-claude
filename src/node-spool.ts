// Replies waiting for a node that cannot be called.
//
// A reply goes back to the node its message came from by calling it
// (/v1/send). Some machines accept no incoming connections (a managed Mac, a
// strict firewall); they can still call out. So when the origin cannot be
// reached, the reply is left here instead, and the origin collects it with its
// own long-poll (/v1/poll) and reports what it sent.
//
//   <dir>/<origin id>/<entry>.json         a SendPayload waiting
//   <dir>/<origin id>/<entry>.result.json  what the origin did with it
//
// Any process may queue (a session's MCP server sends its own replies); the
// daemon's node server hands entries out. The queuing process waits for the
// result, so its caller still learns the message ids WeChat gave the reply.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NODE_SPOOL_DIR } from "./paths.js";
import { isNodeId } from "./remote-user.js";
import type { SendPayload, SendResult } from "./node-transport.js";

export type SpoolEntry = { id: string; payload: SendPayload };
export type SpoolOutcome = { id: string; result?: SendResult; error?: string };

const RESULT = ".result.json";

function originDir(dir: string, originId: string): string {
  if (!isNodeId(originId)) throw new Error(`invalid node id ${originId}`);
  return path.join(dir, originId);
}

function writeAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const isEntryId = (id: string): boolean => /^\d{13}-[0-9a-f]{16}$/.test(id);

export function enqueue(dir: string, originId: string, payload: SendPayload): string {
  const d = originDir(dir, originId);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  // Time first, so a name sort is the order replies were written in.
  const id = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;
  writeAtomic(path.join(d, `${id}.json`), payload);
  return id;
}

// Entries for an origin, oldest first, as many as fit in `maxBytes` of file
// data (always at least one).
export function pending(dir: string, originId: string, maxBytes: number): SpoolEntry[] {
  const d = originDir(dir, originId);
  let names: string[];
  try {
    names = fs.readdirSync(d);
  } catch {
    return [];
  }
  const entries: SpoolEntry[] = [];
  let bytes = 0;
  for (const name of names.filter((n) => n.endsWith(".json") && !n.endsWith(RESULT)).sort()) {
    const id = name.slice(0, -".json".length);
    if (!isEntryId(id) || fs.existsSync(path.join(d, `${id}${RESULT}`))) continue;
    let payload: SendPayload;
    try {
      payload = JSON.parse(fs.readFileSync(path.join(d, name), "utf-8")) as SendPayload;
    } catch {
      continue; // being removed
    }
    bytes += payload.image?.data.length ?? 0;
    if (entries.length > 0 && bytes > maxBytes) break;
    entries.push({ id, payload });
  }
  return entries;
}

// The origin reports an entry done; the queuing process picks the result up.
export function complete(dir: string, originId: string, outcome: SpoolOutcome): void {
  if (!isEntryId(outcome.id)) return;
  const d = originDir(dir, originId);
  if (!fs.existsSync(path.join(d, `${outcome.id}.json`))) return; // gave up already
  writeAtomic(path.join(d, `${outcome.id}${RESULT}`), outcome);
}

function remove(d: string, id: string): void {
  for (const f of [`${id}.json`, `${id}${RESULT}`]) {
    try {
      fs.unlinkSync(path.join(d, f));
    } catch {}
  }
}

// Wait for the origin to report the entry, then clear it. Gives up (and
// withdraws the entry) after `timeoutMs`.
export async function awaitResult(
  dir: string,
  originId: string,
  id: string,
  timeoutMs: number
): Promise<SendResult> {
  const d = originDir(dir, originId);
  const end = Date.now() + timeoutMs;
  for (;;) {
    let outcome: SpoolOutcome | undefined;
    try {
      outcome = JSON.parse(fs.readFileSync(path.join(d, `${id}${RESULT}`), "utf-8")) as SpoolOutcome;
    } catch {}
    if (outcome) {
      remove(d, id);
      if (outcome.error !== undefined || !outcome.result) {
        throw new Error(outcome.error ?? "the origin node did not send the reply");
      }
      return outcome.result;
    }
    if (Date.now() > end) {
      remove(d, id);
      throw new Error(`node ${originId} cannot be called and did not collect the reply`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}
