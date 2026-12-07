import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Single source of truth for the on-disk layout under ~/.claude/wechat.
export const WECHAT_DIR = path.join(os.homedir(), ".claude", "wechat");
export const SESSIONS_DIR = path.join(WECHAT_DIR, "sessions");
export const INBOX_DIR = path.join(WECHAT_DIR, "inbox");
export const TYPING_DIR = path.join(WECHAT_DIR, "typing");
export const MEDIA_DIR = path.join(WECHAT_DIR, "media");
export const CURSOR_FILE = path.join(WECHAT_DIR, "cursor.txt");
export const DAEMON_PID_FILE = path.join(WECHAT_DIR, "daemon.pid");
export const DAEMON_LOG_FILE = path.join(WECHAT_DIR, "daemon.log");
export const EXPIRED_FLAG_FILE = path.join(WECHAT_DIR, "expired.flag");
// Timestamp of the last WeChat call that actually succeeded — the only local
// evidence that the cached bot token is still valid (see login-state.ts).
export const LOGIN_VERIFIED_FILE = path.join(WECHAT_DIR, "login-verified");
export const CONFIG_FILE = path.join(WECHAT_DIR, "config.json");
// Raw incoming messages, written only when WECHAT_DEBUG_RAW=1. The API's
// message shape is documented only in part — quoted replies in particular — so
// being able to see exactly what arrived turns guesswork into diagnosis.
export const RAW_LOG_FILE = path.join(WECHAT_DIR, "raw.log");
// Per-user timestamp of the last reply a session actually sent back to WeChat,
// so the daemon can tell "session answered" from "session went silent".
export const REPLIES_DIR = path.join(WECHAT_DIR, "replies");
// What each session last said to each WeChat user, so a quoted reply can be
// routed back to the session that wrote the quoted message (see outbox.ts).
export const OUTBOX_FILE = path.join(WECHAT_DIR, "outbox.json");
// Drop a file here to make a session's watcher re-announce its pending inbox
// (used after a usage limit lifts, when the original announcement is long gone).
export const NUDGE_DIR = path.join(WECHAT_DIR, "nudge");
// One file per session the daemon wants WeChat attached to, for the hook in
// that session to pick up (see attach.ts).
export const ATTACH_DIR = path.join(WECHAT_DIR, "attach");
export const USAGE_STATE_FILE = path.join(WECHAT_DIR, "usage-limit.json");
// Last answer from the npm registry about the newest published version, so
// /sessions can mention an available update without asking npm every time.
export const UPDATE_CHECK_FILE = path.join(WECHAT_DIR, "update-check.json");
// This node's id, the other wechat-claude nodes it knows, and which node each
// WeChat user is currently controlling (see node-registry.ts).
export const NODES_FILE = path.join(WECHAT_DIR, "nodes.json");
// Replies waiting for a node that accepts no connections (node-spool.ts).
export const NODE_SPOOL_DIR = path.join(WECHAT_DIR, "node-spool");

// Create the tree owner-only (0700) — it holds the bot token, context tokens,
// and downloaded media. chmod (not just mkdir mode) so directories created
// before this hardening, or with a looser umask, are tightened too.
export function ensureDirs(extra: string[] = []): void {
  for (const dir of [
    WECHAT_DIR,
    SESSIONS_DIR,
    INBOX_DIR,
    TYPING_DIR,
    REPLIES_DIR,
    NUDGE_DIR,
    ATTACH_DIR,
    ...extra,
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
