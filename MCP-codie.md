# Codie MCP Support — Implementation Plan

Status: in progress — Phases 0–5 implemented; Phases 6–7 pending release work
Scope of this delivery: **Codie CLI + TUI only**
Desktop app: explicitly deferred to a later phase
Last updated: 2026-11-30

> **Delivery status:** Phases 0–5 are implemented for the CLI and TUI with
> `MCP-001`–`MCP-026` tests green under `cargo xtask spec-check --strict`.
> This includes stdio and Streamable HTTP transports, trust-gated project config,
> permissions, result caps, the management commands, comment-preserving writes,
> tool filters, server instructions in the prompt, opt-in read-only hints,
> OAuth 2.1 with PKCE/DCR/CIMD and a `0600` token store, `codie mcp auth`/`logout`,
> live `tools/list_changed` refresh, bounded remote retries, stdio restart on the
> next call, and TUI `/mcp` status/reload plus runtime `enable|disable`.
> Persisted scope changes use the CLI. Phase 6 desktop and release work remain.

---

## 1. Goal

Make Codie a first-class **MCP client**. A user should be able to add an MCP server in one command, see whether it connected, and then use its tools from the Codie TUI and one-shot CLI without writing protocol code or hand-editing fragile config.

This plan is phase-wise. Every phase is independently shippable, keeps `cargo xtask spec-check --strict` green, and leaves the binary usable.

### In scope for the current delivery

- MCP client over **stdio** and **Streamable HTTP**
- Tools (not resources/prompts as first-class features yet)
- User config + trusted-project config
- `codie mcp add/list/get/remove/enable/disable/check/add-json`
- Comment-preserving config writes
- TUI `/mcp` status command
- Permissions, timeouts, cancellation, result caps, env sanitization
- Spec, tests, docs, changelog

### Explicitly out of scope for the current delivery

- Desktop Settings UI and Tauri changes
- RPC protocol/`get_config` shape changes
- Codie as an MCP server
- MCP resources and prompts as first-class tools/commands
- Sampling, elicitation, roots
- OAuth (deferred to Phase 5 in this plan)
- Dynamic `tools/list_changed` without restart (Phase 5)
- Server pooling/shared connections

---

## 2. Research summary

How comparable tools do it:

| Tool | Add UX | Scope model | Config shape | Remote auth | Status |
|---|---|---|---|---|---|
| **OpenCode** | `mcp add <name> --url <url>` or `mcp add <name> -- <cmd> [args]`; `--env`, `--header`, `--global` | project default, user global | `mcp.servers.<name>` with `type: local\|remote` | OAuth default (PKCE/DCR/CIMD) | `mcp list`, `/mcps` |
| **Claude Code** | `claude mcp add --transport http\|stdio\|sse`, `--env`, `--header`, `--scope local\|project\|user`, `add-json` | local / project / user | `mcpServers` in `.mcp.json` / `~/.claude.json` | OAuth via `/mcp` | `mcp list/get`, `/mcp` |
| **Codex** | `codex mcp add`, `codex mcp login` | user + trusted project | `[mcp_servers.<name>]` in TOML | OAuth, bearer, header helper | config + desktop list |
| **Gemini CLI** | `mcp add -s user\|project -t stdio\|http\|sse -e -H`, `list/remove/enable/disable` | user / project | JSON `mcpServers` | OAuth + env sanitization | `mcp list`, `/mcp` |
| **Cursor / Claude Desktop** | edit JSON | global file | `mcpServers` JSON | headers / OAuth | app UI |

### Patterns worth copying

1. One command for both transports: `--url` for remote, `--` for local stdio.
2. `--env` and `--header` flags, with `${VAR}` references rather than inline secrets.
3. `list`, `get`, `remove`, `enable`, `disable`.
4. Explicit scope, with the resolved config path shown to the user.
5. JSON import for the ubiquitous `mcpServers` block (`add-json`).
6. Sanitized environment for spawned stdio servers.
7. Live status with tool counts and actionable errors.
8. OAuth for remote servers (the biggest real-world gap; Phase 5).
9. Server-provided instructions added to the system prompt.
10. Per-server tool allow/deny filters and timeouts.

### Decisions taken

| Decision | Choice | Rationale |
|---|---|---|
| Config key | `[mcp.servers.<name>]` | Familiar from OpenCode; keeps MCP settings together |
| Default scope for `mcp add` | **user** (`~/.config/codie/config.toml`), `--project` opt-in | Codie's project config is trust-gated; most MCP servers carry personal credentials |
| Remote auth in first slice | Headers + `${VAR}` only | Keeps the first delivery small; 401 gets a clear "needs authentication" status |
| OAuth | Phase 5 | Requires token store, PKCE, DCR/CIMD, browser callback, tests |
| Tool naming | `mcp__<server>__<tool>` | Matches Codie's lowercase wire names and avoids built-in collisions |
| Read-only MCP tools | Mutating by default (prompt/deny) | MCP `readOnlyHint` is a server claim; opt-in later |
| Project config | `.codie/config.toml`, trusted only | Consistent with extensions (`EXT-007`) |
| Desktop | Deferred | Current request is CLI/TUI only |
| Protocol SDK | `rmcp` 3.12 | Official SDK, Apache-2.0, MSRV 1.88 matches workspace |

---

## 3. Architecture

### New crate

`crates/codie-mcp`

```toml
[dependencies]
codie-core = { workspace = true }
rmcp = { version = "3.12", default-features = false, features = [
  "client",
  "transport-child-process",
  "transport-streamable-http-client-reqwest",
] }
serde = { workspace = true }
serde_json = { workspace = true }
thiserror = { workspace = true }
tokio = { workspace = true }
tokio-util = { workspace = true }
tracing = { workspace = true }
```

Dev-only:

```toml
[dev-dependencies]
codie-testkit = { workspace = true }
tempfile = { workspace = true }
wiremock = { workspace = true }
```

### Modules

| File | Responsibility |
|---|---|
| `src/lib.rs` | `McpSet`, public status types, re-exports |
| `src/config.rs` | `McpConfig`, `ServerConfig`, validation, `${VAR}` expansion, precedence |
| `src/client.rs` | Per-server connection, handshake, list/call, shutdown, warnings |
| `src/tool.rs` | `McpTool: codie_core::Tool`, result mapping |
| `src/status.rs` | `McpServerStatus`, status snapshot for TUI/CLI output |
| `tests/` | Fake server fixture + conformance tests |

### Runtime model

- One `McpSet` per Codie process (per sidecar in later desktop phases).
- Servers connect concurrently at startup, each with a timeout.
- A failed server becomes a warning; it never aborts startup.
- `McpTool` holds an `Arc` to its server connection, so tools remain valid for the run.
- `McpSet` is kept alive for the lifetime of the TUI/one-shot run.
- On exit, clients close and stdio children are terminated.
- No `unsafe` (workspace lint).

### Tool naming and mapping

```
wire name = mcp__<sanitized-server>__<sanitized-tool>
```

Rules:

- Lowercase.
- Characters outside `[a-z0-9_]` become `_`.
- Collapse repeated underscores; trim leading/trailing underscores.
- Total length ≤ 64 characters.
- If longer, replace the tail with `__<8-hex sha256>`.
- Server names are validated as `[a-z0-9_-]{1,32}` before use.
- Collisions with built-ins, extensions, or other MCP tools are skipped with a warning. An MCP tool never shadows a built-in.
- Keep `wire name -> (server, remote tool name)` in memory.
- Provenance is attached to `ToolResult::details` as `{ "mcp": { "server", "tool" } }`.

### Result mapping

| MCP content | Codie representation |
|---|---|
| `text` | `Content::Text` |
| `image` | `Content::Image { data, mime_type }` |
| `audio` | text placeholder `[audio: <mime>, <n> bytes]` |
| `resource` (text blob) | `Content::Text` |
| `resource` (binary blob) | text placeholder, never raw base64 |
| `resource_link` | text with name + URI |
| `structuredContent` | `ToolResult::details` plus compact JSON text fallback |
| `isError: true` | `ToolResult::error`, preserving content |

Caps:

- `result_max_bytes` default 256 KiB; truncate with a visible marker.
- `max_tools_per_server` default 100.
- `max_servers` default 20.

### Permissions

- All MCP tools are non-read-only by default.
- TUI: interactive approval prompt.
- Headless one-shot: denied unless the wire name is in `[permissions] allow` or `--allow`.
- `--allow-all` includes every MCP wire name.
- `--tools` accepts MCP wire names.
- No wildcard matching in this delivery. Users can list names with `codie mcp list --json`.
- Phase 4 may add opt-in `readOnlyHint` handling behind `mcp.trust_read_only = true`.

### Security

- Stdio children receive a **sanitized base environment**:
  - allowed: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `TZ`
  - everything else only via explicit `env`
- `${VAR}` expansion only in `env` and `headers`.
- Missing variable for an enabled server: skip that server with a warning; do not silently send an empty secret.
- Secrets are never logged, never returned by status, and never placed in tool results.
- Project MCP config is ignored unless the project is trusted.
- Tool output is untrusted data, same policy as extension output.
- `--no-mcp` disables all connections for scripts and tests.
- If a literal secret is written by `mcp add`, set the config file mode to `0600` on Unix and print a `${VAR}` hint.

---

## 4. Configuration reference

### Files and precedence

1. CLI flags (highest)
2. Project: `<repo>/.codie/config.toml` `[mcp]` — only when trusted
3. User: `~/.config/codie/config.toml` `[mcp]`
4. Defaults

For a server with the same name, the higher-precedence definition **replaces** the lower one entirely (no deep merge). This is predictable and matches OpenCode.

### Shape

```toml
[mcp]
enabled = true
connect_timeout_secs = 10
catalog_timeout_secs = 20
tool_timeout_secs = 120
result_max_bytes = 262144
max_tools_per_server = 100
max_servers = 20
trust_read_only = false          # reserved; Phase 4

[mcp.servers.everything]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-everything"]
env = { LOG_LEVEL = "info", SOME_TOKEN = "${SOME_TOKEN}" }
cwd = "."
disabled = false
timeout_secs = 120
connect_timeout_secs = 10
protocol = "auto"                # auto | legacy | 2026-07-28
include_tools = []
exclude_tools = []

[mcp.servers.context7]
url = "https://mcp.context7.com/mcp"
headers = { CONTEXT7_API_KEY = "${CONTEXT7_API_KEY}" }
timeout_secs = 60
include_tools = ["resolve-library-id", "get-library-docs"]
```

### Validation

- Exactly one of `command` or `url` must be present.
- `command` must be non-empty and executable lookup is deferred to connect time.
- `url` must be absolute; `https` required except `http://localhost`, `http://127.0.0.1`, `http://[::1]`.
- `protocol` must be one of the three values.
- Server names `[a-z0-9_-]{1,32}`, unique after normalization.
- Limits: args ≤ 128 entries, env ≤ 128 entries, headers ≤ 64 entries, value lengths ≤ 8 KiB.
- Invalid or disabled servers are reported, not fatal.
- `include_tools` + `exclude_tools`: exclude wins; if include is non-empty, only listed tools load.

---

## 5. CLI reference

### `codie mcp add`

```sh
# Remote, user scope (default)
codie mcp add context7 --url https://mcp.context7.com/mcp

# Remote with header and env reference
codie mcp add github --url https://api.githubcopilot.com/mcp/ \
  --header 'Authorization=Bearer ${GITHUB_TOKEN}'

# Local stdio
codie mcp add everything --env LOG_LEVEL=info -- npx -y @modelcontextprotocol/server-everything

# --env KEY stores ${KEY}; --env KEY=value stores a literal
codie mcp add postgres --env DATABASE_URL -- npx -y @modelcontextprotocol/server-postgres

# Project scope (trust-gated)
codie mcp add db --project --env DATABASE_URL -- npx -y @modelcontextprotocol/server-postgres

# Disabled on arrival
codie mcp add flaky --disabled -- npx -y some-mcp-server
```

Flags:

| Flag | Meaning |
|---|---|
| `--url <url>` | Remote Streamable HTTP server |
| `--project` | Write to `.codie/config.toml` instead of user config |
| `--env KEY=VALUE` / `--env KEY` | Explicit env value / `${KEY}` reference |
| `--header 'Name=Value'` | HTTP header; value may contain `${VAR}` |
| `--cwd <path>` | Stdio working directory; relative to workspace |
| `--timeout-secs <n>` | Per-call timeout override |
| `--connect-timeout-secs <n>` | Per-server connect override |
| `--protocol auto\|legacy\|2026-07-28` | MCP protocol negotiation |
| `--include-tools a,b` | Tool allowlist |
| `--exclude-tools a,b` | Tool denylist |
| `--disabled` | Write config without connecting at startup |
| `--force` | Overwrite an existing server entry |

Behavior:

- `--` separates Codie flags from the stdio command and its args.
- Reject `--url` and `--` together.
- Validate before writing.
- Preserve comments/formatting with `toml_edit`.
- Print the resolved scope, file path, and a next step:
  `Added context7 to ~/.config/codie/config.toml. Run 'codie mcp list' to check it.`
- If `--project` is used and the project is untrusted, print:
  `Project config is written but will not load until this project is trusted. Run codie here and approve trust.`

### `codie mcp add-json`

Accepts a bare entry or a Claude Desktop / Cursor style `mcpServers` block.

```sh
codie mcp add-json filesystem \
  '{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","."]}'

codie mcp add-json --project tools.json
```

Behavior:

- Bare object: add one server under the provided name.
- `{"mcpServers":{...}}`: add every entry; `--force` required for existing names.
- Convert the common `command` + `args` + `env` and `url` + `headers` shapes.
- Reject unknown/ambiguous shapes with actionable errors.
- Never echo resolved secret values.

### `codie mcp list`

```
✓ context7    http   connected    2 tools
✗ sentry      http   needs authentication (OAuth not yet supported)
○ db          stdio  disabled
✗ broken      stdio  failed: command not found
```

Flags:

- `--json` machine-readable output with scope, transport, status, tool names, error.
- `--no-connect` config-only (fast, no child processes).
- `--project` / `--global` filter by scope (optional).

`list` connects in parallel with a short timeout (default `connect_timeout_secs`, capped at 10s for the command).

### `codie mcp get <name> [--json]`

Shows the resolved entry, scope, config path, transport, status, tool names, and last error. Never prints expanded headers/env values; show `${VAR}` references verbatim.

### `codie mcp remove <name> [--project]`

Removes the entry from the selected scope, preserves comments, and prints what was removed. If the same name exists in both scopes, require `--project` or `--global` to disambiguate.

### `codie mcp enable|disable <name> [--project]`

Toggles `disabled` in the selected scope without deleting the entry. Warns if the resulting config is not the winning definition for that name.

### `codie mcp check [name]`

Connects and reports tools/errors. Alias for `list` with connection enabled; no config-only mode.

### TUI commands

- `/mcp` — list servers with transport, state, tool count, and last error.
- `/mcp tools <name>` — list that server's wire names and descriptions.
- `/mcp check` — reconnect/check every server.
- `/mcp enable|disable <name>` — Phase 5 (config write + dynamic reload).
- `/mcp reload` — Phase 5 (dynamic registry refresh).

For the first slice, config changes still require a Codie restart.

---

## 6. Phase plan

Each phase adds only the spec requirements it can satisfy, so `xtask spec-check --strict` stays green after every phase.

### Phase 0 — Decisions, spec skeleton, dependency spike

Goal: de-risk the SDK and lock the contract before wiring anything into Codie.

Tasks:

- [ ] Add `crates/codie-mcp` skeleton with `lib.rs`, `config.rs`, and a compile-only `client.rs`.
- [ ] Add `rmcp = "3.12"` with the exact feature set and run `cargo tree -p codie-mcp`.
- [ ] Verify `rmcp` builds on Rust 1.88; confirm `cargo deny check licenses advisories` is clean.
- [ ] Decide default scope (user) and OAuth deferral; record in this file.
- [ ] Create `specs/mcp/0001-client.md` with Phase 1 requirements only:
  `MCP-001` config validation, `MCP-002` stdio connect + tools list, `MCP-003` failure isolation.
- [ ] Add `#[spec]` tests for the config parser.

Exit criteria:

- `cargo check -p codie-mcp` passes.
- `cargo deny check` passes with the new tree.
- Config round-trips and rejects invalid entries.

### Phase 1 — Core stdio client, tools, permissions, CLI wiring

Goal: hand-write an MCP server in `config.toml`, run Codie, and use its tools.

Tasks:

- [ ] `config.rs`: parse `[mcp]`, merge user + trusted project config, validate, expand `${VAR}`, apply caps.
- [ ] `client.rs`: connect via `TokioChildProcess`, `Auto` lifecycle, `list_tools` with pagination.
- [ ] `tool.rs`: `McpTool`, name sanitization/collision handling, text/image/error/structured mapping, size caps, timeout, cancellation, `duration_ms`, provenance.
- [ ] `lib.rs`: `McpSet::start`, warnings, status snapshot, shutdown.
- [ ] `run.rs`: start `McpSet` after extensions, before `select_tools`; generalize `select_tools` and `allowed_tools` to accept MCP names; keep the set alive.
- [ ] `main.rs`: add `--no-mcp`.
- [ ] TUI: tools appear in the registry; approval prompts show MCP wire names.
- [ ] Spec: add `MCP-004` result mapping, `MCP-005` timeout/cancel, `MCP-006` size caps, `MCP-007` permissions, `MCP-008` env sanitization, `MCP-009` trust gating, `MCP-010` `--no-mcp`, `MCP-011` process cleanup.
- [ ] Fixture: `crates/codie-mcp/tests/fixtures/echo_mcp.py` with text/image/error/structured tools and a deliberate stderr line.
- [ ] Tests:
  - config parse/validate/merge
  - connect + list + call against fixture (skip if `python3` absent)
  - bad server isolation
  - timeout and cancellation
  - result cap
  - permission denial/allowlist
  - project config ignored when untrusted
  - `--no-mcp`
  - no orphaned child after shutdown

Exit criteria:

- `codie mcp` not yet required; a hand-written config works in TUI and `codie -p`.
- One broken server warns and the run continues.
- A mutating MCP tool prompts in TUI and is denied headless unless allowed.
- `cargo test -p codie-mcp -p codie-cli`, clippy, and strict spec check pass.

### Phase 2 — Streamable HTTP transport

Goal: remote MCP servers with header auth work.

Tasks:

- [ ] Add `StreamableHttpClientTransport` path selected by `url`.
- [ ] Apply configured headers with `${VAR}` expansion; never log resolved values.
- [ ] Enforce HTTPS except loopback.
- [ ] Classify errors: DNS/TLS/timeout/401/403/5xx; human-readable warnings.
- [ ] 401/403 status becomes `needs authentication (OAuth not yet supported)`.
- [ ] Spec: `MCP-012` HTTP connect, `MCP-013` header expansion + redaction, `MCP-014` 401 messaging.
- [ ] Tests with `wiremock`: list/call, header assertion, 401, 500, timeout.

Exit criteria:

- A header-authenticated remote server lists and calls tools.
- Secrets never appear in warnings/status/debug output.
- Both transports coexist in one `McpSet`.

### Phase 3 — Easy-add UX: `codie mcp` commands + TUI `/mcp`

Goal: no one hand-edits TOML for the common path.

Tasks:

- [ ] Add `toml_edit` workspace dependency.
- [ ] `crates/codie-cli/src/mcp_cmd.rs`:
  - `add`, `add-json`, `list`, `get`, `remove`, `enable`, `disable`, `check`
  - `--project` / `--global`
  - `--force` overwrite protection
  - comment-preserving, atomic writes
  - `0600` when writing literal secrets; hint to use `${VAR}`
- [ ] `main.rs`: `Commands::Mcp(mcp_cmd::McpArgs)`; reject deferred extension flags for management subcommands as today.
- [ ] Status formatting and `--json`.
- [ ] `list` parallel connect with timeout; `--no-connect` fast path.
- [ ] TUI `commands.rs`: `/mcp`, `/mcp tools <name>`, `/mcp check`; autocomplete entries; help text.
- [ ] TUI `app.rs`: hold `Arc<McpSet>`, render status in a scrollable panel.
- [ ] Spec: `MCP-015` comment-preserving writes, `MCP-016` add/add-json validation, `MCP-017` scope precedence + disambiguation, `MCP-018` status/401 output, `MCP-019` enable/disable/remove.
- [ ] Tests with `assert_cmd` + `TempHome`:
  - add remote/local/project entries and assert TOML
  - comments survive add/remove/enable/disable
  - add-json bare and wrapper forms
  - duplicate requires `--force`
  - list statuses against fixture
  - remove ambiguity across scopes
  - `/mcp` parser and palette entry

Exit criteria:

- `codie mcp add … && codie mcp list` is a complete working loop.
- Comments and unrelated config survive every write.
- TUI `/mcp` shows connected servers and tool counts.

### Phase 4 — MCP polish

Goal: make real servers pleasant and safe at scale.

Tasks:

- [ ] Apply `include_tools` / `exclude_tools` at registration and list time.
- [ ] Append MCP `initialize.instructions` to the system prompt as a clearly labeled section.
- [ ] Per-server `timeout_secs`, `connect_timeout_secs`, `protocol` overrides.
- [ ] Prefix server stderr as `[mcp:<server>]` at debug level; surface warnings on failure.
- [ ] Optional `trust_read_only = true`: honor `annotations.readOnlyHint` by treating those tools as read-only in policy. Default false.
- [ ] Tool count and context-bloat guards; warn when a server exposes many tools.
- [ ] Multiple-server ordering determinism and duplicate server warning.
- [ ] Spec: `MCP-020` filters, `MCP-021` instructions in prompt, `MCP-022` per-server overrides, `MCP-023` read-only opt-in.
- [ ] Tests for filters, prompt section, overrides, read-only policy, stderr prefix.

Exit criteria:

- Large servers can be filtered to a useful tool set.
- Server instructions actually affect the system prompt.
- Read-only opt-in is safe and documented.

### Phase 5 — OAuth, dynamic updates, reconnect

Goal: match OpenCode/Claude/Codex for remote servers and live changes.

Tasks:

- [ ] OAuth 2.1 + PKCE, DCR and CIMD where available.
- [ ] Token store at `~/.local/share/codie/mcp-auth.json`, mode `0600`, keyed by server name + URL origin.
- [ ] `codie mcp auth <name>`, `codie mcp logout <name>`, and `needs authentication` status.
- [ ] `oauth = false` for header-only servers; pre-registered client fields for enterprise.
- [ ] On 401: start auth flow or print a clear next step.
- [ ] Dynamic `tools/list_changed`: mutable registry; refresh between runs.
- [ ] `/mcp reload`, `/mcp enable|disable` without restart.
- [ ] Auto-reconnect with bounded backoff for remote servers; stdio restart on next call.
- [ ] Spec: `MCP-024` OAuth flow + token redaction/refresh, `MCP-025` dynamic tool refresh, `MCP-026` reconnect/backoff.
- [ ] Tests: local OAuth fixture (authorization + token endpoints), refresh/expiry, 401 recovery, list_changed update, reconnect.

Exit criteria:

- A public OAuth remote server can be added and authenticated locally.
- Credentials never appear in config or logs.
- New tools from `list_changed` are usable without a restart.

### Phase 6 — RPC and Desktop surface (deferred)

Goal: expose the same MCP support in the desktop app. **Not part of the current delivery.**

Tasks (future):

- [ ] Extend `get_config` RPC response with a secret-free `mcp` summary.
- [ ] Desktop `EffectiveConfig` type + read-only Settings section.
- [ ] Per-window sidecar pooling/shared MCP connections.
- [ ] Desktop "restart session" affordance after config edits.
- [ ] RPC integration tests and Tauri bindings.

### Phase 7 — Docs, changelog, release

Continuous, completed before release.

- [ ] `docs/src/mcp.md` — setup, config reference, tools, permissions, security, debugging, limits.
- [ ] `docs/src/SUMMARY.md` — add MCP.
- [ ] `docs/src/configuration.md` — config table entry.
- [ ] `docs/src/security.md` — env sanitization, trusted project config, prompt-injection data policy.
- [ ] `docs/src/introduction.md`, `PLAN.MD`, `ROADMAP.md` — remove MCP from the 1.0 non-goals; link this plan.
- [ ] `README.md` — feature bullet + quickstart.
- [ ] `CHANGELOG.md` — Unreleased → Added.
- [ ] Bump workspace version to `0.10.0` (minor, pre-1.0 feature).
- [ ] Release checks.

---

## 7. Spec requirements map

`specs/mcp/0001-client.md` frontmatter and body are extended phase by phase. Requirement → test mapping:

| ID | Requirement | Phase |
|---|---|---|
| MCP-001 | Config validates transports, names, limits, and defaults | 0/1 |
| MCP-002 | A stdio server connects and its tools are listed | 1 |
| MCP-003 | A failed server is isolated; others and startup continue | 1 |
| MCP-004 | MCP results map to Codie content/errors correctly | 1 |
| MCP-005 | Tool calls honor timeout and cancellation | 1 |
| MCP-006 | Result bytes, tool count, and server count are capped | 1 |
| MCP-007 | MCP tools are mutating by default and allowlisting works | 1 |
| MCP-008 | Stdio children get a sanitized environment | 1 |
| MCP-009 | Untrusted project MCP config is ignored | 1 |
| MCP-010 | `--no-mcp` prevents all MCP connections | 1 |
| MCP-011 | Shutdown closes clients and kills children; no orphans | 1 |
| MCP-012 | Streamable HTTP servers connect and list/call tools | 2 |
| MCP-013 | Header `${VAR}` expansion works and resolved values stay secret | 2 |
| MCP-014 | 401/403 produces an actionable auth status, not a raw error | 2 |
| MCP-015 | `mcp add/remove/enable/disable` preserve comments and formatting | 3 |
| MCP-016 | `add` and `add-json` validate and reject ambiguous input | 3 |
| MCP-017 | Scope precedence and cross-scope disambiguation are deterministic | 3 |
| MCP-018 | `list/get` status output is correct and secret-free | 3 |
| MCP-019 | enable/disable/remove affect only the selected scope | 3 |
| MCP-020 | include/exclude tool filters apply at registration | 4 |
| MCP-021 | Server instructions are added to the system prompt | 4 |
| MCP-022 | Per-server timeouts and protocol overrides apply | 4 |
| MCP-023 | Opt-in read-only annotations affect policy only when configured | 4 |
| MCP-024 | OAuth login, token storage, refresh, and redaction work | 5 |
| MCP-025 | `tools/list_changed` refreshes tools without restart | 5 |
| MCP-026 | Remote reconnect/backoff and stdio restart-on-next-call work | 5 |

Every ID must have a `#[spec("MCP-0XX")]` test before the phase merges. `xtask spec-check --strict` is the gate.

---

## 8. Test strategy

### Unit

- Config parser: valid/invalid, precedence, `${VAR}`, limits, disabled.
- Name sanitization: lowercase, symbols, length, hash suffix, collisions.
- Result mapping: text, image, audio, resource, link, structured, error.
- Truncation.
- Scope resolution and TOML editing.

### Integration

- Fake stdio MCP server (Python fixture) for connect/list/call/error/progress/timeout.
- `wiremock` for Streamable HTTP, headers, 401/403/5xx.
- `assert_cmd` + `TempHome` for `codie mcp` commands.
- TUI command parsing and status rendering.
- CLI run with a real `codie` binary against the fixture using `FakeProvider` where possible.

### Conformance gates

```sh
cargo test -p codie-mcp
cargo test -p codie-cli
cargo test -p codie-tui
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all -- --check
cargo deny check
cargo xtask spec-check --strict
```

No schema/bindings changes are expected in Phases 0–5 because the RPC surface is untouched.

### Manual acceptance

1. Add a stdio server with one command; `codie mcp list` shows connected + tools.
2. Add a header-auth remote server; tools list.
3. Start Codie with a broken server; it warns and runs.
4. Use an MCP tool in the TUI; approval prompt appears; allow once works.
5. Headless `codie -p` denies an unallowed MCP tool with a recoverable error.
6. `codie mcp disable` then start; server is absent.
7. `codie mcp remove`; comments in config remain.
8. Untrusted project config does not load.
9. `--no-mcp` starts with no child processes.
10. Kill an in-flight call; the run continues.

---

## 9. File-level change list

| Area | Files |
|---|---|
| New crate | `crates/codie-mcp/Cargo.toml`, `src/lib.rs`, `src/config.rs`, `src/client.rs`, `src/tool.rs`, `src/status.rs`, `tests/*`, `tests/fixtures/*` |
| Workspace | `Cargo.toml` (member + dependency + `toml_edit`) |
| CLI wiring | `crates/codie-cli/src/run.rs`, `src/main.rs`, `src/mcp_cmd.rs`, `Cargo.toml` |
| TUI | `crates/codie-tui/src/commands.rs`, `src/app.rs`, `src/lib.rs` (expose MCP status) |
| Spec | `specs/mcp/0001-client.md` |
| Docs | `docs/src/mcp.md`, `docs/src/SUMMARY.md`, `configuration.md`, `security.md`, `introduction.md`, `PLAN.MD`, `ROADMAP.md`, `README.md` |
| Changelog | `CHANGELOG.md` |
| Desktop | **none in this delivery** |

---

## 10. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| `rmcp` API churn | Rework | Pin `3.12`; isolate all SDK types inside `codie-mcp`; adapter tests |
| Startup latency from many servers | Slow CLI start | Concurrent connect, global cap, `--no-mcp`; lazy startup in Phase 5 |
| Context bloat from large tool catalogs | Cost/quality | `include_tools`/`exclude_tools`, `max_tools_per_server`, warnings |
| Tool-name collisions | Model picks wrong tool | Namespace prefix, skip collisions, deterministic order |
| Secret leakage | Credential exposure | `${VAR}` only, sanitized env, redaction tests, no status echo |
| Project config executes commands | Supply-chain risk | Trust gate, explicit `--project`, docs |
| Hung server | Stuck run | Per-call timeout, cancellation, bounded connect, process kill |
| Dynamic tool refresh races | Inconsistent prompts | Defer to Phase 5 with a mutable registry and between-run refresh |
| OAuth callback/browser complexity | Remote servers unusable | Phase 5; clear `needs authentication` message until then |
| Windows process cleanup | Orphans | Track in cross-platform phase; job objects later |

---

## 11. Release checklist

- [ ] All phase exit criteria met.
- [ ] `cargo fmt`, clippy, tests, deny, spec-check green.
- [ ] Docs and changelog updated.
- [ ] Version bumped to `0.10.0`.
- [ ] `cargo build --release -p codie-cli --bin codie` succeeds.
- [ ] Manual acceptance list completed on macOS.
- [ ] Desktop app explicitly unchanged; note in release notes that MCP is CLI/TUI-only for now.
- [ ] If desktop support is requested later, rebuild the sidecar and bundle in Phase 6.

---

## 12. Open questions

1. Default scope for `mcp add`: user (recommended) vs project (OpenCode-style).
2. OAuth timing: Phase 5 (recommended) vs pull forward.
3. Should `codie mcp list` connect by default (recommended, like OpenCode/Gemini) or stay config-only with `check` doing live checks?
4. Do we want wildcard permission entries (`mcp__github__*`) in Phase 4 or exact names only?
5. Should project MCP config live in `.codie/config.toml` (recommended) or a dedicated `.codie/mcp.toml`?
