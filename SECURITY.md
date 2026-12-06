# Security Policy

## Threat model — read this before running

wechat-claude bridges a **chat channel** to **command execution on your
computer**. A message like `/run <task>` starts a Claude Code session on your
machine, and `/close` / `/stop` terminate processes. Treat the bot as a remote
control for your laptop.

Key facts to understand:

- **Anyone who can message your bot can drive your machine.** There is
  currently no per-sender authorization check — every incoming WeChat message
  is acted on. Only enable the bot for an account that only you can message,
  and never share or publicize the bot.
- **`/run` defaults to `--permission-mode auto`.** A classifier reviews each
  action and blocks risky ones (auto mode must be available on your Claude
  account). Repeated blocks or a classifier failure make Claude Code fall back
  to asking, and the detached task then waits for an answer. `/run -y <task>`
  uses `--dangerously-skip-permissions`: no review at all.
- **The first `/run -y` accepts skip-permissions mode on your behalf.**
  Claude Code gates that mode behind a one-time interactive dialog, which a
  detached tmux session can never answer — the task would hang on the prompt
  forever. So the daemon sets `bypassPermissionsModeAccepted` in
  `~/.claude.json` before launching, and says so in its reply the one time it
  does. If you would rather grant that yourself, accept the dialog once by
  running `claude --dangerously-skip-permissions` at the computer, or stay on
  plain `/run`, which never touches the flag.
- **The bot token is stored at `~/.claude/wechat/session.json`** (mode 0600).
  The whole `~/.claude/wechat/` directory is created 0700. Anyone with read
  access to your home directory can impersonate your bot.
- **Multiple nodes (off until you set a secret) open a network port.** With
  `wechat-claude node init` / `node secret`, the daemon listens on TCP 47321
  (node-to-node requests) and UDP 47322 (LAN announcements). A forwarded
  message is handled exactly like one from the node's own WeChat — `/run -y`
  included — so **the shared secret is as powerful as your WeChat account**:
  anyone holding it can drive every node. Every request, answer and
  announcement is HMAC-SHA256 signed with it, timestamped (±2 min) and carries
  a nonce that is refused if reused; every request also names the node it is
  for, so one captured on its way to one node is refused by the others (whose
  nonce caches never saw it); a node found on the LAN is trusted only
  after it answers a signed challenge at that address. Traffic is **not
  encrypted**: across untrusted networks, connect nodes over a VPN (e.g.
  Tailscale) rather than exposing the port. The TCP port listens on every
  interface unless `wechat-claude node bind <address>` pins it to one.
  `wechat-claude node off` turns it off.
- **Run only on machines you control.** Do not run the daemon on shared or
  multi-user hosts, and do not expose it to untrusted contacts.

## Recommended hardening

- Keep the bot conversation private (a single-user chat).
- Use `/run -y` only when you are actively watching the task.
- If you use multiple nodes, keep the secret private, firewall port 47321 to
  your own machines (or, when they only meet over a VPN, `wechat-claude node
  bind <VPN address>` so it is not listening anywhere else), and rotate it with `wechat-claude node init --force` (then
  `node secret` on every other node) if it may have leaked.
- Review `~/.claude/wechat/config.json` `repoDirs` — only list directories you
  are comfortable running tasks in.

## Reporting a vulnerability

Please report security issues privately by opening a
[GitHub security advisory](https://github.com/Neil-UWA/wechat-claude/security/advisories/new)
rather than a public issue. We aim to respond within a week.
