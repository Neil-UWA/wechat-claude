[中文](README.md) | English

# wechat-claude

Control Claude Code from your phone via WeChat. Message a task like
`/run fix the login bug` and a Claude Code session runs it on your machine and
sends the result back to your chat. Built on the ilink Bot API — no
third-party dependencies beyond the MCP SDK.

> ⚠️ **This runs code on your computer from chat messages.** Read
> [SECURITY.md](SECURITY.md) before using it. Run it only on a machine you
> control and an account only you can message.

## Prerequisites

- **Node.js 20+** and **[Claude Code](https://claude.com/claude-code)**.
- **WeChat with ClawBot / ilink Bot access.** The bot is bound to *your* WeChat
  account by scanning a QR code at login; it is not publicly discoverable and
  strangers cannot message it. macOS is the first-class platform (launchd
  autostart + native notifications); Linux/Windows run the daemon manually.

## Architecture

```
WeChat User ←→ ilink Bot API ←→ Daemon (polling + routing) ←→ Inbox Files ←→ MCP Server (Claude Code)
```

- **Daemon**: Standalone Node.js process that polls WeChat for messages, handles routing commands, and writes messages to per-session inbox files. Runs independently of Claude Code.
- **MCP Server**: Lightweight tool server registered with Claude Code. Reads from its session's inbox, sends replies via ilink API. No polling.

## Setup

```bash
npm install -g wechat-claude-sessions
wechat-claude setup
```

Install it **globally**, not with a bare `npx` — `setup` registers absolute
paths (MCP server, launchd service) that must survive past the current shell,
and npx's cache is not a stable location. Building from a git checkout works
too: see [CONTRIBUTING.md](CONTRIBUTING.md).

`setup` registers the MCP server, installs the `/wechat` slash command into
`~/.claude/commands/`, and walks you through QR login (it opens the QR image in
your browser — scan it with WeChat). The bot token is saved to
`~/.claude/wechat/session.json` (mode 0600); you won't scan again unless it
expires.

Then start the daemon and enable monitoring:

```bash
wechat-claude daemon install   # macOS: install as a launchd service (auto-start + restart)
# or, without autostart:
wechat-claude daemon           # run it in the foreground / your own supervisor
```

Finally, type `/wechat` in any Claude Code session. That starts a persistent
watcher (`dist/watch-inbox.js`) that reacts to messages instantly via
`fs.watch` and marks the session `👀 monitoring`. The daemon also auto-starts on
`/wechat` and after a successful login if it isn't already running (it's a
singleton, guarded by a pid file).

`wechat-claude daemon install` generates the launchd plist for *your* paths
from a packaged template and writes it to
`~/Library/LaunchAgents/com.wechat-claude.daemon.plist` — no manual editing.
Re-run it after a Node version switch or a global upgrade to refresh the paths.
Other CLI commands: `wechat-claude login` (re-auth) and `wechat-claude status`.

If the WeChat login expires, the daemon posts a macOS notification and sets a
flag that `wechat_status` surfaces, so the next `/wechat` prompts a re-login —
see [Troubleshooting](#troubleshooting) since you'll be away from the Mac.

## WeChat Commands

Send these from WeChat to control routing:

| Command | Description |
|---------|-------------|
| `/sessions` or `/ls` | List active Claude Code sessions (`👀` = monitoring, actively reading messages; `📌 bound` = your messages go here; `📥 default` = plain messages go here). Two lines per entry: `📌 5. fintary:main (fintary-69) 👀` and `dir: fintary/data-sync-field-mapping · active 3h ago`. The leading glyph is 📌 (bound) or 📥 (default receiver) on the one row plain messages go to, and ●/○ (active in the last 2 min or not) elsewhere, so "where do my messages land" reads from the left column; same-named sessions carry the Claude Code cross-session name in parentheses; the directory is where Claude currently is (a worktree as `repo/worktree`). Idle sessions follow under `Idle (N):`. Two legend lines under the list: what the receiver glyph means, and how to `/s` (the example uses a number that is actually listed). Ends with a labelled version paragraph, `📦 Running version: wechat-claude @ v1.2.0`; a dev build shows its full version (e.g. `v1.2.0-dev.session-naming.12.2f0809f`) so test builds can be told apart. When npm has a newer `latest`, an upgrade notice follows (npm is asked at most every 6 hours; the last answer is reused if it can't be reached, and a failed attempt is not retried for 30 minutes) |
| `/s <number> <message>`<br>`/<number> <message>` | Send message to session by its number (`/3 hi` is short for `/s 3 hi`; the shorthand is digits-only, so a mistyped command is never delivered as if the typo were a session name). Numbers are stable for a session's lifetime — they never shift when other sessions open or close (retired numbers aren't reused; numbering resets once all sessions are gone) |
| `/use <number\|name\|pid>` | Bind your chat to one session: every plain message goes straight to it (survives daemon restarts). `/use off` unbinds; `/use` shows the current binding. Closing the bound session clears the binding automatically |
| `/s <name> <message>` | Send message to session by name (fuzzy match; if ambiguous, prefers the monitored / most recently active one) |
| *(quote a reply, then type)* | **Quote** a session's reply in WeChat and write your answer: the message goes to the session that wrote the quoted reply — no `/s`, and your binding is left alone (see [Quoted replies](#quoted-replies)) |
| `/s <pid> <message>` | Send message to session by pid (duplicate names are listed as `name#pid`) |
| `/run [-y] [dir] <task>` | Start a new Claude session in tmux to run a task. The launched session is instructed to send its result back to WeChat. Runs with `--permission-mode auto` by default: routine actions go ahead and ones the classifier judges risky are blocked (auto mode must be available on your Claude account). If the classifier keeps blocking or fails, Claude Code falls back to asking and the task waits there; check with `/runs`. Pass `-y` to skip all permission prompts (`--dangerously-skip-permissions`); the first such run accepts skip-permissions mode in `~/.claude.json` on your behalf — a detached session cannot answer Claude Code's one-time dialog — and says so in its reply; see [SECURITY.md](SECURITY.md) |
| `/runs` | List running `/run` task sessions |
| `/stop <name>` | Kill a `/run` task session (names start with `wc-`) |
| `/close <number\|name\|pid>` | Close a Claude session remotely — terminates its Claude process (and MCP server) and removes it from the list. Unsaved work in that session is lost. If a name matches several sessions it lists them instead of guessing; `/close <name> all` closes all matches, `/close idle` cleans up every unmonitored session idle for 2+ hours. Every close reply ends with a remaining-session summary |
| `/usage` | Check whether Claude's usage limit is what's blocking replies. Runs one tiny headless probe (Haiku by default — see below) |
| `/node [number\|local\|add\|rm]` | Multiple machines: list / control wechat-claude on your other machines (see [Multiple nodes](#multiple-nodes)) |
| `/help` | Show command help |
| *(no prefix)* | Send to the most recently active **monitoring** session (falls back to most recently active overall) |

Delivery feedback: if a message lands in a session that isn't monitoring its
inbox, the daemon [attaches WeChat to it](#auto-attach) and tells you which way
it went; if a delivered message is still unread after 2 minutes, it sends a
reminder.

### Usage limits (when every session goes quiet)

When the Claude account hits its usage limit, **every** session goes silent at
once: model calls are rejected, so nothing is read and nothing is answered —
from WeChat that is indistinguishable from a dead daemon. So the daemon works
it out itself:

1. A delivered message with no reply for 90 seconds, **and** a target session
   whose *own* transcript (`~/.claude/projects/….jsonl` — the MCP server records
   the exact path, so a busy neighbour sharing the directory can't mask it)
   hasn't been written for 60 seconds — i.e. it isn't busy, it is stuck —
   triggers one headless probe (`claude -p ok`, with no MCP servers loaded).
2. If the probe confirms a usage limit, the daemon says so on WeChat with the
   expected reset time, and suppresses the misleading "that session may not be
   monitoring" reminder. Messages you send meanwhile are still delivered, with
   a note attached.
3. When the limit lifts, the daemon sends a recovery message and gets the
   unanswered work moving: messages still in an inbox only need their watcher
   poked (the original announcement is long gone and never repeats); messages
   Claude *read* but never got to answer are put back in the inbox first, since
   there is nothing left to announce. Only deliveries with no reply are
   replayed, so nothing is handled twice.

Probes cost a little quota, so: only one runs at a time; at most one every 5
minutes while things look healthy; once a limit is confirmed probes are free
(the request is rejected outright), and a known reset time is waited out.

Optional config (`~/.claude/wechat/config.json`):

```json
{ "probeModel": "claude-haiku-4-5-20251001", "claudeBin": "~/.local/bin/claude" }
```

- `probeModel` — model used for the probe. Haiku by default: cheap, and
  subscription limits are account-wide, so it is rejected by the same limit.
  Set `"default"` to probe with your own default model — needed if the limit you
  care about is an Opus-only weekly cap.
- `claudeBin` — path to the `claude` executable, only needed when launchd's
  minimal PATH can't find it (`~/.local/bin`, `~/.claude/local`, Homebrew and
  `/usr/local/bin` are tried).

Incoming images are downloaded and decrypted automatically to
`~/.claude/wechat/media/` (cleaned up after 7 days); the routed message text
contains the local path (`[图片: /path/to/file.png]`) so the receiving Claude
session can open the file directly.

### /run directory resolution

`/run <name> <task>` resolves `<name>` in this order:

1. An active session whose name (or directory basename) matches
2. An absolute path
3. `<dir>/<name>` for each search directory — the `repoDirs` entries in
   `~/.claude/wechat/config.json` (optional, e.g. `{"repoDirs": ["~/code"]}`;
   entries must be absolute or `~`-prefixed, invalid entries are reported)
   plus the parent directory of every active session's cwd (the home
   directory itself is never used as a search root)

If the first word looks like a directory name but resolves nowhere, the run
is cancelled with an explanation instead of silently executing in another
directory. Use `/run . <task>` to force the default directory when the task
text happens to start with a path-like word.

## Multiple nodes

Each machine logs in to its own WeChat and runs its own daemon; they can be joined
into one group, so the WeChat on any of them controls the others.

**1. Enable** (on every machine, all with the same secret):

```bash
wechat-claude node init                  # first machine: make a secret and enable
wechat-claude node secret <same secret>  # every other machine: join
wechat-claude node name office-mac       # optional: the name shown in /node
wechat-claude daemon restart
```

**2. Discovery**

- **Same LAN**: automatic. Every node broadcasts a signed announcement on UDP
  47322 every 30 seconds; a node that hears one calls the sender back on its TCP
  port (47321 by default) and trusts it only once it gets an answer signed with
  the secret, so forged or replayed announcements do nothing.
- **Different networks**: send `/node add <IP or hostname>[:port]` in WeChat (or
  run `wechat-claude node add <address>`). Both sides register each other. The
  other node has to be able to call this one back: behind NAT, set
  `wechat-claude node advertise <public address>` (and forward the port), or use
  a VPN address such as Tailscale's.
- **A machine that accepts no incoming connections** (a managed Mac, a strict
  firewall) works as long as it can reach the other node: it keeps a long poll
  open to every node it knows, and a node that cannot call it keeps its replies
  until that poll collects them, then this machine sends them on its WeChat.
- **Listening on one address only**: the TCP port listens on every interface by
  default (LAN discovery and adding by IP need other machines to reach it). If
  your nodes only talk over a VPN, `wechat-claude node bind <this machine's VPN
  address>` (e.g. a Tailscale 100.x address) listens there alone; `node bind
  all` goes back to the default.

**3. Control**

| Command | Description |
|---------|-------------|
| `/node` | List nodes: `0` is this machine, the others are numbered in the order they joined, with online state and how they were found (LAN / added by you / added us); 👉 marks the node you control |
| `/node <number\|name>` | Control that node: **every message and command** you send afterwards (`/ls`, `/run`, `/use`, plain messages, images…) is forwarded there and handled as if it came from that node's own WeChat |
| `/node local` | Back to this machine (or `/node 0`) |
| `/node add <address>` | Add a node by address |
| `/node rm <number\|name>` | Remove a node, on both sides; it is not rediscovered until you `/node add` it again |
| `/node help` | Multi-node help |

When the controlled node is done, its replies (command output, Claude's
answers, `/run` end notices…) come back through the node you wrote to, on **the
WeChat you are using**, prefixed with `[node name]`. `/node` commands always run
on the node you are talking to, so you can always switch back. Control is kept
per WeChat user and survives daemon restarts.

On the node a message was forwarded to, its sender is an address of the form
`node~<origin node id>~<WeChat user id>`; a Claude session just replies to it,
and `wechat_send_text` / `wechat_send_image` relay that back to the origin node.

## MCP Tools

| Tool | Description |
|------|-------------|
| `wechat_login` | Generate QR code for WeChat login |
| `wechat_login_poll` | Poll QR code scan status |
| `wechat_get_messages` | Read and clear incoming messages from inbox |
| `wechat_send_text` | Send a text reply to a WeChat user |
| `wechat_send_image` | Send an image file (with optional caption) to a WeChat user |
| `wechat_set_session_name` | Set a custom name for routing |
| `wechat_status` | Check connection, daemon, and session info |
| `wechat_logout` | Disconnect and clear session |

## Session Naming

Sessions are automatically named based on the working directory:

- Git repo: `reponame:branch` (e.g., `myapp:main`)
- Worktree: `reponame/worktree-name` (e.g., `myapp/feature-x`)
- Non-git: directory name

To pick a name, pass it when you start monitoring: `/wechat integration`.
That names the session and starts the watcher in one go; running it again on
a session that already has that name is a no-op. You can also call
`wechat_set_session_name` on its own at any time. A name must be a single word
without whitespace (`/s <name> <msg>` reads one word), must not be purely
numeric (it would be read as a session number or pid), and must not collide
with another live session — a collision is refused with the holder's pid
rather than silently suffixed.

**Two namespaces — don't mix them up.** The names above are **WeChat routing
names**, used only in `/s <name> <msg>`. Claude Code gives every session its
own, separate name (e.g. `myapp-a9`), which is what other Claude sessions must
pass to `SendMessage` (see `ListAgents`). `wechat_status` lists both side by
side in `Active sessions` (the `SendMessage: ...` column), and `/s` accepts the
Claude Code name as an alias, so whichever name you saw will route.

That also makes **relaying** possible: a plain message lands in the default or
bound session, but you may mean another one ("tell integration to run the
tests"). The receiving session works out the target from the `Active sessions`
list (routing name, `SendMessage:` name, or working directory), forwards it
with `SendMessage`, tells you on WeChat which session it went to and how to
`/s` it directly next time, and relays the reply back.

## File Layout

```
~/.claude/wechat/
├── session.json          # ilink bot token (persisted login)
├── config.json           # optional settings (e.g. repoDirs for /run)
├── bindings.json         # /use bindings (WeChat user -> session)
├── nodes.json            # this node's id, the other nodes it knows, and the node each WeChat user controls
├── outbox.json           # recent replies per session (how a quoted reply finds its session; 24h; written via temp file + rename, so a reader never sees a partial file)
├── session-numbers.json  # stable session number registry
├── media/                # downloaded incoming images (7-day retention)
├── context_tokens.json   # shared context tokens (daemon ↔ MCP server)
├── daemon.pid            # daemon process ID
├── daemon.log            # daemon output
├── cursor.txt            # message polling cursor
├── expired.flag          # present when the WeChat login has expired
├── login-verified        # timestamp of the last WeChat call that succeeded
├── usage-limit.json      # known Claude usage-limit state (incl. notified users)
├── update-check.json     # last `latest` version seen on npm (for the /ls upgrade notice)
├── replies/              # last time each session replied to each WeChat user
│   └── <pid>--<userId>
├── nudge/                # signal to re-announce a backlog (after a limit lifts)
│   └── <pid>
├── sessions/             # registered Claude Code sessions
│   └── <pid>.json
├── inbox/                # per-session message queues
│   └── <pid>.json
├── heartbeat/            # watcher heartbeats (session is 👀 monitoring)
│   └── <pid>
└── typing/               # typing indicator state
    └── <userId>
```

## CLI

```bash
wechat-claude setup              # configure, then log in
wechat-claude configure          # Register MCP server, /wechat command and rename hook, write the two settings under Security; no login
wechat-claude login              # (Re)authenticate by scanning a QR code
wechat-claude status             # Show login / daemon / service state
wechat-claude daemon             # Run the daemon in the foreground (dies with the terminal)
wechat-claude daemon start       # Start it in the background
wechat-claude daemon stop        # Stop it (unloads the launchd job when one owns it)
wechat-claude daemon restart     # Restart it (use after upgrading)
wechat-claude daemon install     # Install as a launchd service (macOS)
wechat-claude daemon uninstall   # Remove the launchd service
wechat-claude daemon status      # Check daemon / service state
wechat-claude daemon log         # Tail the daemon log
wechat-claude node               # Multiple nodes: this node's state and the nodes it knows
wechat-claude node init          # Make a shared secret and enable multi-node (first machine)
wechat-claude node secret <s>    # Join using another node's secret
wechat-claude node add <address> # Add a node on another network (also name/port/discovery/advertise/bind/rm/on/off)
wechat-claude remove-hook        # remove the hooks setup added (rename, auto-attach; run before uninstalling)
```

In a git checkout the same commands are available as npm scripts
(`npm run daemon:install`, …), which just delegate to the CLI.

### Upgrading

```bash
npm install -g wechat-claude-sessions@latest
wechat-claude configure          # pick up config a new version adds (no QR scan)
wechat-claude daemon restart
```

Both long-lived processes keep the old code in memory until they are replaced.
`daemon restart` handles the daemon (reloading the launchd job when one is
installed, otherwise stopping and respawning it). The MCP server belongs to
Claude Code, so reconnect it there — `/mcp` → `wechat` → Reconnect — and run
`/wechat` again to re-attach the inbox watcher, which is bound to the old
server's pid.

## How It Works

1. **Daemon** polls WeChat via the ilink Bot API (`getupdates` long-polling)
2. Incoming messages are parsed and routed:
   - Commands like `/sessions`, `/run`, `/close`, `/use` are handled by the daemon
   - `/s <target> <msg>` routes to a specific session's inbox
   - A message quoting a session's reply goes to that session (see
     [Quoted replies](#quoted-replies))
   - A plain message goes to your bound session (`/use`), else the most
     recently active session that is `👀 monitoring`
3. When a message is routed, the daemon starts a "typing" indicator on WeChat
4. **MCP Server** reads from its inbox when Claude calls `wechat_get_messages`
5. Claude processes the message and replies via `wechat_send_text`
6. The MCP server clears the typing indicator file; the daemon detects this and stops typing
7. If a message goes unread *and* unanswered for too long, the daemon checks
   whether Claude's usage limit is the cause and explains it on WeChat (see
   [Usage limits](#usage-limits-when-every-session-goes-quiet))

## Reply footer

Every reply a session sends to WeChat (`wechat_send_text`, and the caption of
`wechat_send_image`) ends with one line saying which session is speaking and
how to answer it directly:

```
—— from naming (#4) · reply directly: /s 4 <message>
```

The number is the stable one from `/ls`, fixed for the session's lifetime. It
doubles as the fallback for [quoted replies](#quoted-replies): a quote that kept
the footer names its session outright. When
several sessions answer into the same chat you no longer have to `/ls` and guess
who said what. To turn it off, add `"replyFooter": false` to
`~/.claude/wechat/config.json`.

## Auto-attach

When a message goes to a session that has **not** run `/wechat` — by `/s`, a
`/use` binding, a quoted reply or default routing — the daemon attaches WeChat
to it for you, so you don't have to go back to that terminal and type `/wechat`:

- **The session runs in tmux and sits idle at its prompt**: the daemon types
  `/wechat` and Enter into its pane; it attaches within seconds and costs no
  quota. Only when idle — with a permission dialog open, the Enter would answer
  the dialog — and only when the input box is empty: with an unsent draft
  there, the Enter would submit it with `/wechat` stuck on the end, so the next
  route is used instead. The daemon also checks the pane really runs that Claude process,
  so it never types into the wrong one.
- **Anything else** (not in tmux, or busy): the daemon starts a short headless
  `claude -p` (your default model, given only the `SendMessage` tool, in the
  default permission mode, no MCP servers loaded)
  that tells the session to attach over Claude Code's own cross-session
  messaging. It wakes idle sessions too; about 20 seconds and a few cents each.
  It is addressed by the session's messaging socket, not its name, so duplicate
  names can't misroute it.
- **Fallback**: if that relay fails (no `claude` binary, usage limit reached,
  …), the daemon leaves an attach request for the hook `wechat-claude setup`
  installs (`PostToolUse` + `Stop`): the session is told to attach at its next
  tool call (a subagent's doesn't count) or before it stops, and the daemon
  tells you so on WeChat. A request lapses after 6 hours, or when its session
  exits.

The daemon's reply says which route was taken; messages sent while an attach
is still under way say so. A session is not triggered twice
within 2 minutes. To turn this off and get just the warning, add
`"autoAttach": false` to `~/.claude/wechat/config.json`. The relay needs
`crossSessionInbound` set to `"accept"` (`setup` sets it); otherwise its message
waits for review.

## Quoted replies

With several sessions talking into one WeChat chat, `/s <number>` is precise but
wordy. The quick way is WeChat's own **quote**: long-press (or right-click) a
session's reply → Quote → type your answer. That message is delivered to the
session that wrote the quoted reply.

- It overrides both your binding (`/use`) and default routing, but **only for
  that one message** — quoting is "just this one, to you", not a rebinding
- The receiving session is shown a one-line excerpt of what you quoted, so a
  reply like "make it blue" arrives with the context it needs
- Quoting a command's output (an `/ls` listing, say) routes nowhere special; the
  usual rules apply
- Image replies can be quoted too (the send's message ids are recorded with it);
  the excerpt shows your caption, or `[image]` when there was none
- Quoting *and* `/s <number>` together is fine: the explicit target wins, and the
  quoted message still comes along as context
- If the session that wrote the quoted message is gone, WeChat tells you so and
  the message is routed normally

**How it is recognised**: WeChat's quote is a `ref_msg` carrying the quoted
message's **id and timestamp — and no text at all**. The send API does hand back
the id of each message we send, so whenever a session replies the MCP server
records that id along with the text in `outbox.json` (session id, name, text,
message ids — kept 24 hours, 200 entries at most), and an incoming quote is
looked up by id.

(That id is 19 digits, past 2^53, so `JSON.parse` rounds its last digits away —
it is read out of the raw response text with a regex instead. Once parsed it
cannot be recovered.)

Each record also keeps Claude Code's own name for the session. A session id is a
pid, and `/mcp` hands out a new one, but it is still the session you were
talking to — that name follows it across the reconnect. The WeChat routing name
is deliberately *not* used for this: it is derived from repo and branch, so two
sessions in one checkout share it and an exited session's name passes to the
next one opened there — following it would answer a stranger. When the identity
doesn't check out, the quote is reported as belonging to a session that's gone.

Match order: the quoted message's id, then the quoted text (some clients put the
quote in the message text; a truncated one matches on its prefix), then the
[reply footer](#reply-footer) inside that text, and finally a send whose time is
within 15 seconds of when the quoted message was created. So it still works with
the footer turned off (`"replyFooter": false`), or for a reply sent by a version
that recorded no id.

The footer is trusted for the **name** it carries, not its `#number`: retired
numbers are never reused, but the counter restarts at 1 once every session is
gone, so a day-old `#3` can lead to a session that never sent that message. When
the name doesn't check out, the quote is reported as belonging to a session
that's gone rather than guessed at. The timestamp is likewise a last resort,
used only when the reply recorded no id at all — so quoting your own message
can't hand the reply to whichever session happened to be talking at the time.

Since WeChat sends no quoted text, the "you quoted this" excerpt handed to the
session is reconstructed from the text kept in `outbox.json`.

If a quote doesn't route where you expect, run the daemon with
`WECHAT_DEBUG_RAW=1`: every incoming message is dumped raw to
`~/.claude/wechat/raw.log`, so you can see what your WeChat client actually
sent.

## Language

Bot replies default to Chinese (the WeChat audience). To switch to English, set
`lang` in `~/.claude/wechat/config.json`:

```json
{ "lang": "en" }
```

All user-facing strings live in `src/i18n.ts` (`zh` + `en`); the `WECHAT_LANG`
environment variable overrides the config value.

## Security

wechat-claude executes code on your machine in response to chat messages. Read
[SECURITY.md](SECURITY.md) for the full threat model. In short:

- Only the account that scanned the login QR can message the bot; it is not
  publicly discoverable and (currently) cannot be added to group chats.
- `/run` runs in auto mode by default, where risky actions are blocked by a
  classifier; `/run -y <task>` skips all permission prompts
  (`--dangerously-skip-permissions`).
- The bot token lives in `~/.claude/wechat/session.json` (0600); the whole
  data directory is 0700. Run only on a machine you control.
- `setup` / `configure` change two things in `~/.claude/settings.json` so a
  session can work while you are away from the keyboard:
  - `permissions.allow` gains `mcp__wechat`: every tool of the wechat MCP
    server, `wechat_login` / `wechat_logout` included. In auto mode these no
    longer go through the classifier — when it fails ("gave no verdict") a
    reply simply doesn't go out.
  - `crossSessionInbound` is set to `"accept"` (only if you haven't set it). A
    WeChat message relayed to another session is otherwise held for manual
    review whenever the two sessions run in different permission modes, and
    you are not there to review it. The trade-off: messages from any of your
    own Claude sessions on this machine are delivered without review. Remove
    the key if you don't want that.

- Multiple nodes: anyone with the shared secret can send commands to all your
  nodes (`/run -y` included) — keep it like a password. Every request and
  answer between nodes is HMAC-signed with it, with a timestamp, a replay nonce
  and the id of the node it is for (a request to A cannot be replayed to B);
  the content itself is **not encrypted**, so across the internet use a VPN
  (e.g. Tailscale) or another encrypted channel, and `wechat-claude node bind
  <VPN address>` to listen on that interface only. The files forwarded with one
  message may total up to 40 MB. Turn it off with
  `wechat-claude node off` when you don't need it.

## Troubleshooting

- **The bot stopped replying.** The WeChat login likely expired — the daemon
  exits on expiry and can no longer send messages. Back at the Mac, run
  `wechat-claude status`; if logged out, `wechat-claude login` (or
  `/wechat` in a session) to re-scan. Restart the daemon if needed.
- **`status` says logged in, but sending fails.** The token is only cached
  locally, and it can be revoked elsewhere (e.g. `wechat-claude uninstall` on
  another machine). That is why the `Logged in:` line carries a qualifier:
  `(verified …)` means a WeChat call actually succeeded recently, while
  `(UNVERIFIED …)` means nothing has confirmed the token — don't count on it.
  Re-run `wechat-claude login` (or `/wechat`) to re-scan.
- **The watcher stopped.** It prints one `WECHAT: watcher stopping — …` line
  saying why and exits non-zero (a silent exit 0 is indistinguishable from a
  clean shutdown). If it was superseded — an MCP reconnect gave the session a
  new id — run `wechat_status` and start a watcher with the new command.
- **`/run` says "找不到目录".** The name didn't resolve to a project; add its
  parent to `repoDirs` in `~/.claude/wechat/config.json`, pass an absolute
  path, or use `/run . <task>` to run in the default directory.
- **Logged in, still receiving nothing.** `wechat-claude login` and `setup` now
  start the daemon themselves, restarting one that is already running — it
  holds the credential it read at startup, so after a re-login it would keep
  polling with the old token and then delete the session file the new login
  just wrote. `wechat-claude daemon start` / `stop` control it by hand.
- **A message got no response.** Check `wechat-claude daemon status` and
  `wechat-claude daemon log`. If the target session isn't `👀 monitoring`, run
  `/wechat` in it or bind with `/use <n>`.
- **`daemon install` did nothing on Linux/Windows.** launchd is macOS-only;
  run the daemon under your own supervisor (`wechat-claude daemon`, systemd,
  pm2…).

## Uninstall

```bash
wechat-claude remove-hook       # remove the hooks setup added (rename, auto-attach) from ~/.claude/settings.json
wechat-claude daemon uninstall  # remove the launchd service (macOS)
claude mcp remove wechat        # unregister the MCP server
rm ~/.claude/commands/wechat.md # remove the slash command
rm -rf ~/.claude/wechat         # remove tokens, inboxes, media, config
npm uninstall -g wechat-claude-sessions
```

## Requirements

- Node.js 20+
- Claude Code
- WeChat with ClawBot / ilink Bot access
- macOS for launchd autostart and native notifications; Linux/Windows work
  with a manually supervised daemon
