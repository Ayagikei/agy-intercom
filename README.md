# agy-intercom

English | [简体中文](README.zh-CN.md)

A session intercom and coordination plugin for Google Antigravity (`agy` desktop app). It lets
multiple Antigravity sessions on the same machine discover each other, inspect titles, live status
and leases grouped by same project by default, message or ask peers directly, and reserve builds,
verification and emulators with cooperative leases.

It also bridges to the local Pi intercom broker when available, so Antigravity and Pi sessions can
discover and message each other across runtimes.

Zero third-party dependencies. Requires Node.js >= 22.

---

## What it solves

- **Same-project parallel work**: `intercom_list` defaults to `scope="project"` and shows sessions
  working in the same directory or other worktrees of the same repo, plus their declared tasks. Use
  `intercom_claim("build:<project>")` or `intercom_claim("verify:<project>")` to serialize rebuilds,
  heavy tests or exclusive acceptance before running them, so two sessions do not run the same heavy
  step at once.
- **Cross-project device coordination**: reserve emulators or physical devices with
  `intercom_claim("emulator:<device name>")` or `"device:<id>"`. Leases expire after 30 minutes by
  default so a crashed session cannot hold a resource forever. Use
  `intercom_list({ scope: "all" })` (CLI `--all-projects`) when you need to see sessions in other
  projects; lease views are always global.
- **Direct session messaging**: ordinary messages do not wake history. A separate
  `intercom_wake` requires a full ID and local human approval for each message.
- **Session status and titles**: titles, running/idle status, project, cwd, branch, step count,
  declared `topic` / `role` / `note` and held leases come from Antigravity's live data plus the
  plugin's registration.

- **Cross-runtime Pi intercom**: when `~/.pi/agent/intercom/broker.sock` is available, `intercom_list`
  also returns Pi sessions (`runtime: "pi"`, ref `pi:<short-id>`) grouped by the same project/scope
  rules, and `intercom_send` / `intercom_ask` route to Pi by `pi:<ref|name>`. Pi-originated messages
  reach AGY through a bridge; to avoid wasting tokens, only currently active AGY sessions or sessions
  stopped within `AGY_INTERCOM_PI_WAKE_WINDOW_SEC` (default 60s, `0` = active only) are registered and
  can be woken natively. Stale idle sessions get inbox delivery without a wake.

---

## Who receives a notification?

Use `intercom_list({ scope: "all", recent_hours: 0 })` for active peers across projects.
By default the list includes active work, background waits and peers seen in the last 60 seconds.
A number such as `0.25` or `24` shows active work plus connected peers seen in the last 15 minutes
or day. `include_all: true` overrides the time filter and includes offline records and known workers.
Prefer verified lease holders; never broadcast to a parent and its workers.

Check `delivery`. Running AGY sessions, fresh working hooks (15 seconds), and sessions stopped
within 60 seconds allow native delivery. A background wait (`notFullyIdle` plus a task count)
with a registered hook gets `inbox` only. Idle Pi peers require confirmation even after a presence
update. Known AGY children and Pi workers (including live agy-pi-bridge session locks) are not
messaging targets. There is no automatic forwarding to a parent. Native or broker acceptance is
not a read receipt; report queued and failed targets separately.

Only when the user explicitly requests a wake, call `intercom_wake({ to: "<full-id>", message: "..." })`
(prefix Pi IDs with `pi:`). macOS asks for confirmation with the ID, title and a message preview;
cancel is the default. Other platforms require an interactive CLI and retyping the ID. No approval,
no send. Resuming expired context may cost many tokens. Never retry a normal refusal with wake automatically.

## Existing options

| Option | Shape | Covered | Gap for this use case |
| --- | --- | --- | --- |
| [`OnlyTerp/agy-connect`](https://github.com/OnlyTerp/agy-connect) | Python CLI + MCP connected to the Antigravity desktop language server | Lists sessions, reads trajectories, sends messages, ask, watch; uses native `agentapi` | Not an AGY plugin; no auto-registration hooks or inbox fallback; reports workspace names rather than grouped project/cwd views; no resource leases |
| [`ctliz/agent-intercom-agy`](https://github.com/ctliz/agent-intercom-agy) (Agent Intercom, pi-intercom lineage) | AGY plugin: MCP + hooks + rules with a cross-harness local broker | Cross Claude/Codex/Pi/OpenCode messaging, teams, ask/reply; native AGY wake mostly in CLI scenarios | Focused on cross-harness messaging; no project/worktree/cwd grouping or live status view; no build/verify/emulator leases; often degrades to polling on desktop |
| [`iambashar/agent-intercom`](https://github.com/iambashar/agent-intercom) | MCP mailbox + AGY native push hook | Cross Claude/Codex/Antigravity `mail_send/check/peers` with idle wake | Mailbox layer only; no project grouping, status board or resource locking |
| Built-in `swarm` / `manage_swarm` | Subagent orchestration inside one conversation | Message board and status for subagents of one coordinator | Connects only subagents of one session, not independent discussions, and cannot queue across projects |

`agy-intercom` therefore implements session discovery, project grouping, live title/status, native
delivery and cooperative leases as one small native Antigravity plugin, without competing with
existing cross-harness brokers.

---

## How it works

An Antigravity plugin is `plugin.json` + `mcp_config.json` + `hooks.json` + `rules/AGENTS.md`.

- **Session identity and registration**: the `SessionStart` hook in `hooks.json` receives
  `{ conversationId, cwd, workspacePaths, modelName, ... }` and registers the session. It enriches
  title, project and branch from Antigravity's local language server. The session gets an 8-char
  short ID (`ref`) that is injected with the identity system message.
- **Live session list**: reads `~/.gemini/<product>/daemon/hub_<port>.json` (pid, httpPort,
  csrfToken) and calls ConnectRPC
  `exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories` on `127.0.0.1` to get
  title, `RUNNING`/`IDLE` status, workspace path, git repository name, branch, step count and last
  modified time. Project keys prefer `repository.computedName`, so different worktrees of the same
  repo land in `same_project_other_cwd`; the same directory lands in `same_cwd`.
- **Message delivery**: invokes Antigravity's own binary
  `agentapi send-message --title=... -- <recipientId> <content>` with
  `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`, using the native agent messaging channel
  only for eligible or explicitly approved recipients. On failure it writes to `inbox/<id>.jsonl`, and the recipient's
  `PreInvocation` / `Stop` hooks inject it on the next model call or before finishing; `Stop` also
  keeps the turn going so messages are not left unseen.
- **ask / reply**: asks are stored under `asks/`, replies under `replies/`. `intercom_ask` polls for a
  bounded wait window. Late replies to dormant AGY sessions go to the hook inbox without waking them.
- **Cooperative leases**: one JSON per resource under `leases/` (file name is sha256), protected by
  an atomic `mkdir` lock for concurrency. Re-claiming from the same session renews the TTL; expiry is
  time-based and does not depend on process liveness.
- **Zero heavy runtime dependencies**: uses only the Node.js standard library (including `fetch` and
  `node:test`). State lives under `~/.gemini/agy-intercom/`; neither MCP nor hooks write or print the
  csrf token.
- **PreToolUse auto-fill**: when an `intercom_*` tool call lacks `session_id`, the hook injects the
  current `conversationId` via `overwrite`. If the host does not expose the expected tool name or the
  hook does not fire, tools still accept an explicit `session_id` (the SessionStart identity message
  and `rules/AGENTS.md` ask for it), so functionality is unaffected.

### Tools

| Tool | Purpose |
| --- | --- |
| `intercom_list` | Same project by default; `scope="all"` expands other projects. Filter by `recent_hours`, or inspect history with `include_all`. Global leases remain visible. |
| `intercom_wake` | Explicit one-message wake with full ID and human confirmation. No automatic retry. |
| `intercom_send` | Send a message to an AGY session (ref, full id, unique title) or a Pi peer (`pi:<ref|name>`, or a unique bare Pi name when no AGY target matches) |
| `intercom_ask` | Send a question and wait for `intercom_reply` (default 60s, max 150s; `0` sends without waiting). Pi asks wait on their broker connection and close if they time out |
| `intercom_reply` | Reply by `askId` through AGY, the hook inbox or Pi, without waking history |
| `intercom_status` | Declare `topic` / `role` / `note` / `declared_state` |
| `intercom_claim` | Acquire or renew a resource lease; when denied, returns holder and `retry_after_sec` |
| `intercom_release` | Release one resource, or all leases held by this session when `resource` is omitted |
| `intercom_leases` | Current active leases and holders |
| `intercom_whoami` | This session's identity, status, leases and pending inbox count |
| `intercom_feedback` | Append a plugin problem or friction entry to the local feedback document with timestamp, version and session context |

`rules/AGENTS.md` is the canonical plugin-level rule file (English) for coordination, lease
discipline, messaging and feedback tracking.

### Pi intercom adapter

The adapter is enabled by default and only activates when a local pi-intercom broker socket exists
(`~/.pi/agent/intercom/broker.sock`, or `$PI_CODING_AGENT_DIR/intercom/broker.sock`). It speaks
pi-intercom protocol v1 (length-prefixed JSON) using only Node.js built-ins, so Pi's `tsx` runtime is
not required. AGY-only sessions work unchanged when Pi is absent.

- **AGY → Pi**: `intercom_list` probes the broker briefly with a transient session and merges Pi
  peers into the normal `same_cwd` / `same_project_other_cwd` / `other_projects` groups with
  `runtime: "pi"` and refs `pi:<8-char>`. `intercom_send` and `intercom_ask` use a short-lived
  broker client to deliver to the target; Pi asks set `expectsReply` and wait for a matching
  `replyTo`, while the Pi ask timeout is connection-bound (no late reply after closing).
- **Pi → AGY bridge**: a small daemon (`bin/pi-bridge.mjs`) registers eligible AGY sessions into the
  Pi roster as `agy:<short>` (model `antigravity`, status running/idle, cwd) and listens for Pi
  messages. Hooks auto-start it (`AGY_INTERCOM_PI_AUTOSTART=off` disables) and it exits once no
  eligible session remains. Inbound Pi messages go to AGY natively (waking the session) only when
  the target is **active** (`RUNNING`, or a just-started working turn), or **stopped recently**
  within `AGY_INTERCOM_PI_WAKE_WINDOW_SEC` (default `60`; set `0` for active-only). Older idle
  sessions are never woken: the message is queued to their hook inbox and appears on the next model
  call. This bounds token use from waking long-dormant conversations.
- **Pi asks**: a Pi message with `expectsReply` becomes an AGY ask record with `transport: "pi"`.
  Replying via `intercom_reply({ ask_id, session_id, message })` sends the answer back through the
  Pi broker with `replyTo` set to the original Pi message id.

Environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGY_INTERCOM_PI` | `on` | Set `off` / `0` / `false` to disable the Pi adapter entirely |
| `AGY_INTERCOM_PI_BROKER_SOCKET` | auto | Override the Pi broker socket path (useful for tests or custom setups) |
| `AGY_INTERCOM_PI_WAKE_WINDOW_SEC` | `60` | Up to 60 seconds: how long after Stop an idle AGY session may still be woken from Pi; `0` = active sessions only |
| `AGY_INTERCOM_PI_AUTOSTART` | `on` | Whether hooks may auto-spawn the bridge daemon; `off` requires manual lifecycle |
| `AGY_INTERCOM_PI_POLL_MS` | `2000` | Bridge eligibility/presence poll interval (minimum 100) |

### Runtime locale

Hook-injected prompts (SessionStart identity, PreInvocation inbox, Stop continuation) adapt to the
detected locale, supporting English and Simplified Chinese. Detection order:

1. `AGY_INTERCOM_LOCALE=en` or `AGY_INTERCOM_LOCALE=zh-CN` (explicit override; `auto` means detect)
2. macOS preferred language (`defaults read -g AppleLanguages`)
3. `LC_ALL` / `LC_MESSAGES` / `LANG`
4. Node/OS default locale (`Intl.DateTimeFormat().resolvedOptions().locale`)
5. English fallback


`agy-intercom doctor` reports the detected `locale` and `localeSource`.

Any `zh*` tag maps to `zh-CN`; unsupported languages fall back to English. Tool names, JSON keys,
error codes, `rules/AGENTS.md` and `feedback.md` intentionally stay in English as the stable
canonical contract so feedback entries and schema fields are consistent across sessions.

### Usage feedback and continuous improvement

`rules/AGENTS.md` is also the plugin-level prompt: when an agent hits a plugin failure or friction
while using the plugin (tool not exposed, scope/session resolution anomaly, delivery anomaly, lease
anomaly, slow hook, etc.), it briefly tells the user in that turn and appends a concise record to
`~/.gemini/agy-intercom/feedback.md` via `intercom_feedback`. It does not interrupt the main task
for feedback and must not log expected behavior or secrets.

The document is created with its header on first write. Entries include timestamp, category,
symptom, plugin version, session ref/title, tool, error code, fallback and suggestion. View or append
manually with:

```bash
node bin/agy-intercom.mjs feedback --list
node bin/agy-intercom.mjs feedback --category session_resolution --symptom "..." --session <ref>
```

Maintainers review entries and mark them `[resolved]` or `[ignored]`. This is a local file; it is
not uploaded or synced automatically.

---

## Installation

```bash
git clone https://github.com/Ayagikei/agy-intercom.git
cd agy-intercom
node scripts/install.mjs --link   # or omit --link to copy
agy plugin validate . --strict
agy plugin list                    # expect agy-intercom (enabled): 1 rule, 1 MCP server, 3 hooks
```

Install location: `~/.gemini/config/plugins/agy-intercom` (symlink to the repo by default).

Then in Antigravity:

1. Confirm `Customizations → Installed` has `Antigravity Intercom` enabled (or open
   `customization://agy-intercom`). Antigravity detects the plugin automatically
   (`agy-intercom_intercom` MCP + hooks).
2. **Start a new conversation** (or restart the app) to trigger the SessionStart hook; then ask the
   agent to "call intercom_list to see which sessions exist".
3. Terminal diagnostics: `node bin/agy-intercom.mjs doctor` (or run the `agy-intercom` binary via a
   symlink/alias).

Uninstall:

```bash
node scripts/uninstall.mjs
```

This removes only the plugin link/directory; session registration, leases, messages and feedback
under `~/.gemini/agy-intercom/` are preserved for manual deletion if desired.

### CLI

```bash
node bin/agy-intercom.mjs doctor
node bin/agy-intercom.mjs list [--self <ref>] [--scope project|all] [--all-projects] [--recent-hours <hours> | --all] [--json]
node bin/agy-intercom.mjs wake <full-id> <message> --from <ref>
node bin/agy-intercom.mjs whoami <ref>
node bin/agy-intercom.mjs status --from <ref> --topic "..." --role implement
node bin/agy-intercom.mjs send <to> <message> --from <ref>
node bin/agy-intercom.mjs ask <to> <question> --from <ref> --timeout 0
node bin/agy-intercom.mjs reply <ask_id> <message> --from <ref>
node bin/agy-intercom.mjs claim verify:<projectName> --from <ref> [--purpose P] [--ttl 1800]
node bin/agy-intercom.mjs release [resource] --from <ref>
node bin/agy-intercom.mjs leases
node bin/agy-intercom.mjs feedback --category session_resolution --symptom "..." --session <ref>
node bin/agy-intercom.mjs feedback --list
```

---

## Data and privacy

- Data directory: `~/.gemini/agy-intercom/` (override with `AGY_INTERCOM_DATA_DIR`), mode 0700,
  files 0600: `sessions/`, `leases/`, `inbox/`, `asks/`, `replies/`, `messages.jsonl` and
  `feedback.md` (agent-appended usage feedback; never uploaded automatically).
- Talks only to local loopback and the local Antigravity language server; the csrf token exists only
  in memory and in the environment of the `agentapi` child process, and is never written to state
  files or printed.

- Cross-runtime Pi messages traverse only the local pi-intercom broker socket; the adapter registers
  transient clients for AGY→Pi sends/asks and, while an AGY session is eligible, a bridge session
  `agy:<short>` in the Pi roster (name, cwd, status, model, pid). It adds no extra message storage
  beyond the normal AGY inbox/asks/log files and never writes Pi configuration.
- Leases are **cooperative**, not enforced locks: they rely on participating sessions following
  `rules/AGENTS.md` and do not stop processes that bypass the plugin. TTL is capped at 24 hours
  (caller-provided `ttl_sec`), default 30 minutes.

## Known limitations and deferred items

- **Real-app verification scope**: verified that the plugin is recognized by Antigravity and `agy`
  and visible to `GetAllPlugins`; real desktop hooks automatically registered two running sessions
  (`sessions/*.json`, `source=hook`, complete title/project/cwd); `list --self` put the same-cwd peer
  in `same_cwd` and reported `running`; the real `agentapi` binary accepted `--title=` (probed with
  a nonexistent recipient). Not yet verified: a real model-driven MCP `intercom_send/ask/reply`
  between two live sessions (to avoid disturbing running conversations), and whether `PreToolUse`
  sees the MCP tool name and auto-fills `session_id` via `overwrite`; if not, explicit `session_id`
  is the fallback. One fresh conversation can confirm both.
- **Single-user, local only**: no cross-machine support (including Pi's SSH relay) and no
  Claude/Codex interop. AGY↔Pi interop is local to one machine through the pi-intercom broker;
  running CLI hubs are included in the AGY list too.
- **Pi adapter scope**: speaks pi-intercom protocol v1 using Node sockets; verified with a fake
  broker and the local real `pi-intercom` broker/CLI (v0.19.0: peer listing and a bridge session
  registered as `agy:<short>`). Windows named-pipe/TCP Pi transport is unverified. AGY→Pi asks are
  connection-bound and close on timeout (no late reply); Pi peers have no AGY leases or declared
  topics. Pi→AGY native wake is intentionally limited to active sessions or sessions stopped within
  the wake window (default 60s) — older idle sessions only get inbox delivery. If hooks cannot
  auto-start the bridge (`AGY_INTERCOM_PI_AUTOSTART=off`), run `node bin/pi-bridge.mjs --daemon`
  manually; it exits when no eligible AGY session remains.
- **`agentapi` returns success for a nonexistent recipient**: probing `send-message` with a
  nonexistent UUID echoed success from the host. "Delivered" therefore does not prove the target
  exists or acted; a target deleted between listing and sending can be silently lost. Getting live
  sessions from `intercom_list` right before sending reduces the risk.
- **No exactly-once delivery**: when native delivery fails and falls back to the inbox, a rare race
  (native received but exit status failed) may duplicate once; ask/reply is idempotent per `askId`,
  ordinary messages have no global dedupe.
- History discovery does not imply wake permission. Only Hub-addressable AGY sessions and connected Pi peers can be contacted.
- `scope` defaults to `project`; if the calling session cannot be resolved (no `session_id` and cwd
  does not uniquely match), the plugin temporarily returns `all` to avoid an empty list, marks
  `scopeFallback="session_unresolved"` and hints to pass `session_id`; the default same-project
  filter returns afterward.
- Session titles and metadata come from Antigravity trajectory summaries; brand-new sessions may
  have an empty or default title until the next hook/list refresh.
- Feedback is a local file and is not synced to maintainers automatically; collect `feedback.md`
  and redact it before sharing.
- Locale adaptation applies to hook-injected prompts only; rules, tool descriptions, structured
  keys, error codes and `feedback.md` stay English on purpose for stable contracts.

## Development and tests

```bash
npm test        # node --test tests/*.test.mjs
agy plugin validate . --strict
```

Tests use a local fake hub (HTTP mock for `GetAllCascadeTrajectories`), a fake `agentapi` script, and
an in-process fake pi-intercom broker/Unix socket. Coverage: project grouping and `scope`
default/expand/invalid/unresolved fallback, unregistered sessions, self identity resolution, lease
mutual exclusion/renewal/expiry/concurrency/wait, native delivery arguments, inbox fallback and hook
injection, Stop continuation, ask/reply and late answers, feedback document/tool/CLI, locale
detection and localized prompts, Pi peer listing/scope, AGY→Pi send/ask/reply correlation, Pi→AGY
wake eligibility/inbox fallback/bridge registration, MCP protocol and the shell launcher.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE) is a source-available license, not standard MIT. It excludes Anthropic and the other parties defined in Section 2(a). Under Section 2(c), independent users may choose their own tools for their own non-Anthropic purposes.
