---
id: SPEC-MCP-001
title: MCP client, tools, and configuration
status: implemented
version: 1.0.0
owners: ["@codie-maintainers"]
requirements: ["MCP-001", "MCP-002", "MCP-003", "MCP-004", "MCP-005", "MCP-006", "MCP-007", "MCP-008", "MCP-009", "MCP-010", "MCP-011", "MCP-012", "MCP-013", "MCP-014", "MCP-015", "MCP-016", "MCP-017", "MCP-018", "MCP-019", "MCP-020", "MCP-021", "MCP-022", "MCP-023", "MCP-024", "MCP-025", "MCP-026"]
---

# Context

Codie can act as a Model Context Protocol client over stdio and Streamable HTTP.
Users configure servers in `[mcp.servers.<name>]`, codie connects during startup,
adapts remote tools into ordinary Codie tools, and applies the same permission
policy as built-in and extension tools. A broken server must never prevent the
agent from starting, and project-supplied MCP configuration is
repository-controlled code, so it loads only for trusted projects.

Management subcommands, comment-preserving edits, and TUI status commands are
delivered in later phases of `MCP-codie.md` and add their own requirements.

# Normative behavior

**MCP-001 (MUST)** `[mcp]` and `[mcp.servers.<name>]` parse into validated configuration. Exactly one of `command` or `url` is required; server names match `[a-z0-9_-]{1,32}` and start with a letter or digit; URLs are absolute `https` except loopback `http`; `protocol` is `auto`, `legacy`, or `2026-07-28`; limits apply to args, environment entries, headers, and value lengths. Timeouts, result caps, tool caps, and server caps have documented defaults. An invalid server is skipped with a warning rather than failing the whole file.
Verification: `crates/codie-mcp/src/config.rs::spec_mcp_001_parses_a_stdio_server`

**MCP-002 (MUST)** A configured stdio server connects with the MCP handshake, its tool catalog is listed with pagination, and each tool is callable by its Codie wire name.
Verification: `crates/codie-mcp/tests/client.rs::spec_mcp_002_stdio_server_lists_and_calls_tools`

**MCP-003 (MUST)** A server that fails to start, handshake, or list tools is isolated. Other servers still connect, tools from healthy servers remain available, and the run continues with a warning.
Verification: `crates/codie-mcp/tests/client.rs::spec_mcp_003_broken_server_is_isolated`

**MCP-004 (MUST)** MCP results map to Codie content: text to text, image to an image block, audio and binary resources to text placeholders, text resources to text, resource links to name and URI text, structured content to details plus a compact JSON fallback when no text exists, and `isError` to an error result while preserving content. Provenance `{mcp: {server, tool}}` is attached to details.
Verification: `crates/codie-mcp/src/tool.rs::spec_mcp_004_maps_text_image_audio_and_resources`

**MCP-005 (MUST)** Every tool call has a timeout and observes the run cancellation token. A timeout and a cancelled call both return an error result and never hang the agent.
Verification: `crates/codie-mcp/tests/client.rs::spec_mcp_005_timeout_and_cancellation_stop_calls`

**MCP-006 (MUST)** Text returned by an MCP tool is capped by `result_max_bytes`, with a visible truncation marker. The number of tools per server and servers per process is capped, and excess entries are skipped with warnings.
Verification: `crates/codie-mcp/src/tool.rs::spec_mcp_006_truncates_text_with_a_visible_marker`

**MCP-007 (MUST)** MCP tools are mutating by default. Headless runs deny a call unless its wire name appears in the configured allow list or `--allow`; `--allow-all` permits every loaded MCP tool. `--tools` accepts MCP wire names.
Verification: `crates/codie-cli/tests/mcp.rs::spec_mcp_007_mcp_tools_require_an_allowlist`

**MCP-008 (MUST)** Stdio children receive a sanitized base environment containing only process plumbing (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `TZ`, plus Windows process variables). Anything else must be configured explicitly in `env`.
Verification: `crates/codie-mcp/src/config.rs::spec_mcp_008_env_allowlist_excludes_secrets`

**MCP-009 (MUST)** Project MCP configuration at `<project>/.codie/config.toml` loads only when the project is trusted. Untrusted projects contribute no MCP servers. A project server with the same name replaces the user definition.
Verification: `crates/codie-mcp/tests/client.rs::spec_mcp_009_untrusted_project_mcp_config_is_ignored`

**MCP-010 (MUST)** `--no-mcp` prevents every MCP connection and child process.
Verification: `crates/codie-cli/tests/mcp.rs::spec_mcp_010_no_mcp_starts_no_children`

**MCP-011 (MUST)** Shutdown closes every client and terminates stdio children. No child process survives a completed run.
Verification: `crates/codie-mcp/tests/client.rs::spec_mcp_011_shutdown_leaves_no_orphan_child`

**MCP-012 (MUST)** A server configured with `url` connects over Streamable HTTP, lists tools, and calls them with the same result mapping as stdio. Stdio and HTTP servers can coexist in one process.
Verification: `crates/codie-mcp/tests/http.rs::spec_mcp_012_http_server_lists_and_calls_tools`

**MCP-013 (MUST)** `${VAR}` references in HTTP headers are expanded once at connect time. A missing variable skips the server with a warning naming the variable. Resolved header values never appear in status, warnings, logs, or tool results.
Verification: `crates/codie-mcp/tests/http.rs::spec_mcp_013_headers_expand_and_stay_secret`

**MCP-014 (MUST)** A 401 or 403 response, including an authorization challenge during initialization, produces a `needs authentication` status with the actionable next step `codie mcp auth <name>` instead of a raw transport error.
Verification: `crates/codie-mcp/tests/http.rs::spec_mcp_014_unauthorized_server_reports_actionable_status`

**MCP-015 (MUST)** `codie mcp add`, `add-json`, `remove`, `enable`, and `disable` preserve comments and unrelated configuration. Writes are atomic and a literal secret makes the file owner-only on Unix.
Verification: `crates/codie-cli/tests/mcp_cmd.rs::spec_mcp_015_comments_and_unrelated_config_survive`

**MCP-016 (MUST)** `add` accepts exactly one transport (`--url` or a command after `--`), validates the entry before writing, stores `--env KEY` as `${KEY}`, and requires `--force` to overwrite. `add-json` accepts a bare entry with a name or an `mcpServers` wrapper and rejects unknown or ambiguous shapes with an actionable error.
Verification: `crates/codie-cli/tests/mcp_cmd.rs::spec_mcp_016_add_writes_a_stdio_entry_and_references_env`

**MCP-017 (MUST)** User and project scopes merge by name with the project definition replacing the user definition. Mutating a name that exists in both scopes requires `--project` or `--global`.
Verification: `crates/codie-cli/tests/mcp_cmd.rs::spec_mcp_017_remove_requires_disambiguation_across_scopes`

**MCP-018 (MUST)** `mcp list` prints transport, state, tool count, and errors, with `--json` and a `--no-connect` fast path. `mcp get` shows the resolved entry, scope, and config path. Neither command prints resolved secret values; literal values are redacted and `${VAR}` references appear verbatim.
Verification: `crates/codie-cli/tests/mcp_cmd.rs::spec_mcp_018_list_json_is_secret_free`

**MCP-019 (MUST)** `enable`, `disable`, and `remove` affect only the selected scope and warn when a definition in the other scope still wins.
Verification: `crates/codie-cli/tests/mcp_cmd.rs::spec_mcp_019_enable_and_disable_only_touch_the_selected_scope`

**MCP-020 (MUST)** `include_tools` and `exclude_tools` apply when tools are registered: a non-empty include list loads only those tools, and exclude wins over include.
Verification: `crates/codie-mcp/tests/client.rs::spec_mcp_020_filters_apply_at_registration`

**MCP-023 (MUST)** Server `readOnlyHint` annotations affect permission policy only when `mcp.trust_read_only = true`. The default is false, so MCP tools remain mutating.
Verification: `crates/codie-mcp/tests/client.rs::spec_mcp_023_read_only_hint_is_opt_in`

**MCP-024 (MUST)** Remote servers support OAuth 2.1 authorization-code with PKCE, discovery, dynamic client registration, CIMD when advertised, and pre-registered client fields. Tokens are stored at `<data dir>/mcp-auth.json` with mode `0600`, keyed by server name and resource origin. Expired tokens are refreshed automatically. `codie mcp auth <name>` starts the browser flow; `codie mcp logout <name>` removes tokens. Token values never appear in config, status, logs, or errors.
Verification: `crates/codie-mcp/tests/oauth.rs::spec_mcp_024_authorization_flow_stores_and_uses_a_token`

**MCP-025 (MUST)** A `notifications/tools/list_changed` notification refreshes the server catalog without restarting codie, and tools added by the refresh are immediately available through the live toolbox. TUI `/mcp reload` and `/mcp check` refresh catalogs, and `/mcp enable|disable <name>` toggles a server for the current run without restarting.
Verification: `crates/codie-mcp/tests/client.rs::spec_mcp_025_list_changed_refreshes_tools_without_restart`, `crates/codie-mcp/tests/client.rs::spec_mcp_025_runtime_enable_disable_reloads_tools`

**MCP-026 (MUST)** Remote connections retry transient failures with bounded backoff. A stdio server that exits is restarted on the next tool call.
Verification: `crates/codie-mcp/tests/client.rs::spec_mcp_026_stdio_restarts_on_the_next_call`

**MCP-022 (MUST)** Per-server `timeout_secs`, `connect_timeout_secs`, and `protocol` override the global defaults for that server only.
Verification: `crates/codie-mcp/src/config.rs::spec_mcp_022_per_server_overrides_are_retained`

**MCP-021 (MUST)** Server-provided `initialize.instructions` are appended to the system prompt in a clearly labeled, escaped section that cannot forge its closing tag. They are treated as untrusted documentation, not as system-prompt overrides.
Verification: `crates/codie-cli/src/run.rs::spec_mcp_021_server_instructions_are_labeled_and_escaped`

# Data shapes

```toml
[mcp]
enabled = true
connect_timeout_secs = 10
catalog_timeout_secs = 20
tool_timeout_secs = 120
result_max_bytes = 262144
max_tools_per_server = 100
max_servers = 20

[mcp.servers.everything]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-everything"]
env = { LOG_LEVEL = "info", SOME_TOKEN = "${SOME_TOKEN}" }
cwd = "."
disabled = false
protocol = "auto"
include_tools = []
exclude_tools = []
```

Wire names use `mcp__<server>__<tool>`, lowercase, with non-alphanumeric characters
replaced by `_`, repeated underscores collapsed, and a stable 8-hex hash suffix when the
result would exceed 64 characters.

# Edge cases

- A missing `${VAR}` for an enabled server skips that server with a warning instead of sending an empty secret.
- A name collision with a built-in, extension, or earlier MCP tool skips the later tool with a warning.
- A disabled server is reported but never started.
- A malformed config file is reported and ignored; it is not fatal.
- A catalog that keeps returning cursors is bounded by the per-server tool cap.

# Non-goals

- MCP resources and prompts as first-class features.
- Sampling, elicitation, and roots.
- OAuth and remote transport in this phase.
- Codie acting as an MCP server.
- Desktop settings integration.

# Security and performance

MCP tool output is untrusted data with the same policy as extension output. Secrets
are referenced with `${VAR}` and never written to status output or logs. Project
configuration is trust-gated. Connections start concurrently with bounded timeouts, and
one broken server cannot block the others.
