# MCP servers

Codie is a Model Context Protocol client. You can add stdio and Streamable HTTP
servers, list their tools, and use those tools from the interactive TUI and
headless runs. Remote servers support header authentication and OAuth 2.1 with
PKCE.

## Quickstart

```sh
# Remote Streamable HTTP server
codie mcp add context7 --url https://mcp.context7.com/mcp

# Header authentication, with the secret read from the environment
codie mcp add github --url https://api.githubcopilot.com/mcp/ \
  --header 'Authorization=Bearer ${GITHUB_TOKEN}'

# Local stdio server
codie mcp add everything --env LOG_LEVEL=info \
  -- npx -y @modelcontextprotocol/server-everything

codie mcp list
```

`mcp add` writes to the user config (`~/.config/codie/config.toml`) by default.
Pass `--project` to write to `.codie/config.toml`; project configuration loads
only after the project is trusted.

`--env KEY` stores `${KEY}`, while `--env KEY=value` stores a literal value. Use
the reference form for credentials. If a literal secret is written, Codie makes
the config file owner-only (`0600`) on Unix and prints a reminder.

## Commands

| Command | Purpose |
|---|---|
| `codie mcp add <name> --url <url>` | Add a Streamable HTTP server |
| `codie mcp add <name> -- <cmd> [args]` | Add a stdio server |
| `codie mcp add-json <name> '<json>'` | Import a bare server entry |
| `codie mcp add-json '<mcpServers block>'` | Import several entries |
| `codie mcp list [--json] [--no-connect]` | Show transport, state, and tools |
| `codie mcp get <name> [--json]` | Show the winning definition |
| `codie mcp remove <name> [--project\|--global]` | Remove one definition |
| `codie mcp enable\|disable <name>` | Toggle `disabled` in one scope |
| `codie mcp check [name]` | Connect and report errors |
| `codie mcp auth <name>` | Run the OAuth browser flow |
| `codie mcp logout <name>` | Remove stored OAuth tokens |

Writes preserve comments and unrelated configuration. When a name exists in
both scopes, `remove` and the toggles require `--project` or `--global`.

## Configuration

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
protocol = "auto"                # auto | legacy | 2026-07-28
include_tools = []
exclude_tools = []

[mcp.servers.context7]
url = "https://mcp.context7.com/mcp"
headers = { CONTEXT7_API_KEY = "${CONTEXT7_API_KEY}" }
timeout_secs = 60
include_tools = ["resolve-library-id", "get-library-docs"]
```

Precedence is CLI flags, then trusted project `.codie/config.toml`, then user
`~/.config/codie/config.toml`, then defaults. A server with the same name in the
project **replaces** the user definition entirely; tables are not deep-merged.

Every server needs exactly one of `command` or `url`. URLs must be `https`,
except `http://localhost`, `http://127.0.0.1`, and `http://[::1]`. Invalid
entries are reported and skipped; they do not prevent Codie from starting.

## Tools and permissions

Remote tools are exposed as `mcp__<server>__<tool>`, lowercase, with a stable
hash suffix if the name would exceed 64 characters. Name collisions with a
built-in, extension, or earlier MCP tool are skipped with a warning.

MCP tools are treated as mutating. In the TUI, a call shows the normal approval
prompt. In a headless run, a call is denied unless its wire name is allowed:

```sh
codie -p --allow mcp__github__create_issue "File the bug"
codie -p --allow-all "Use whatever tools you need"
```

`--tools` accepts MCP wire names, and `codie mcp list --json` prints the names.

## OAuth

For a remote server that uses OAuth, run:

```sh
codie mcp auth github
```

Codie discovers the authorization server, registers a client when the server
supports dynamic registration (or uses `client_id`, `client_secret`, or a Client
ID Metadata Document from configuration), opens the browser with a PKCE
authorization URL, and stores the resulting tokens in
`<data dir>/mcp-auth.json` with mode `0600`. Expired access tokens refresh
automatically when a refresh token is available.

```toml
[mcp.servers.github]
url = "https://api.githubcopilot.com/mcp/"
oauth = true
client_id = "..."                 # optional, pre-registered
client_secret = "${GITHUB_OAUTH_SECRET}"
scopes = ["read:user"]
```

Set `oauth = false` for a header-only server. A configured `Authorization` header
also disables OAuth unless `oauth = true` is explicit. Tokens are keyed by server
name and resource origin, and are never printed by `list` or `get`.

If a server returns 401 or 403, `codie mcp list` reports `needs authentication`
with the `codie mcp auth <name>` next step.

## Live updates and reconnects

A server that sends `notifications/tools/list_changed` triggers a catalog refresh
in the background; newly added tools are immediately usable. In the TUI,
`/mcp reload` (or `/mcp check`) refreshes catalogs and status on demand.

Remote connections retry transient startup failures with bounded backoff. A
stdio server that exits is restarted on the next tool call. In the TUI,
`/mcp enable|disable <name>` changes the current run, while `codie mcp
enable|disable <name>` persists the change.

## Security

- Stdio servers inherit only process plumbing (`PATH`, `HOME`, `USER`,
  `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `TZ`). Everything else
  must be listed in `env`.
- `${VAR}` references expand in `env` and `headers` only. A missing variable
  skips the server instead of sending an empty secret.
- Resolved header and environment values are never printed by status commands.
- Tool output is untrusted data, with the same policy as extension output.
- Project MCP configuration is ignored until the project is trusted.
- OAuth tokens live in `mcp-auth.json` with owner-only permissions and are never
  written to `config.toml` or printed by status commands.

## Debugging

```sh
codie mcp list                 # connect and show status
codie mcp check context7       # one server
codie mcp list --no-connect    # parse config without starting children
codie -v ...                    # stdio server stderr is logged as [mcp:<name>]
```

`--no-mcp` disables all MCP connections for scripts and tests.

## Limits

Text results are capped at `result_max_bytes` with a visible truncation marker.
Audio and binary resources become text placeholders and are never emitted as raw
base64. A server exposes at most `max_tools_per_server` tools, and a run considers
at most `max_servers` servers.

## Current limitations

- MCP resources, prompts, sampling, elicitation, and roots are not first-class
  features.
- `/mcp enable|disable <name>` toggles a server for the current run; the CLI
  commands persist the change for the next run.
- The desktop app does not expose MCP settings in this release.
