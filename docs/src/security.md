# Security

codie executes model-proposed commands on the user's machine. The security posture is therefore part of the
product, not an afterthought: destructive operations are gated by an explicit policy, secrets are redacted, and
project-local resources are untrusted until approved.

## Permission defaults

The confirmed default (D-6) is:

- **Interactive:** read-only tools (`read`, `grep`, `find`, `ls`) are allowed; `write`, `edit`, the platform
  shell (`bash` or `powershell`), and `web_fetch` ask.
- **Headless, print, and JSON modes:** read-only tools are allowed; mutating and network tools are denied unless
  `--allow` or configuration explicitly permits them. `web_fetch` is network egress and requires
  `--allow web_fetch` or `--allow-all`.
- **Policy decisions** are made per tool call, match on tool name plus normalized arguments (command prefix,
  path glob), and are logged with the reason.
- **Project trust:** `.codie/` resources load only after an explicit trust decision. Non-interactive runs default
  to untrusted; `--approve` records the canonical project path in `trust.toml`. A missing or malformed trust file
  grants nothing.
- **Network:** `web_fetch` refuses non-HTTP(S) schemes, loopback, private, link-local, and unspecified addresses,
  re-validates every redirect, and caps response size and time. It sends no credentials or cookies.

The policy engine is the control point. Paths are not sandboxed by default; users who need filesystem
isolation should run codie in a container or VM, and the documentation provides patterns for that.

## Secrets

- API keys are resolved from `--api-key`, the stored credential, or the provider environment variable.
- `auth.json` is mode `0600`, written atomically (temp, fsync, rename), and never committed.
- Keys are redacted from logs, error messages, JSON events, exports, and child environments.
- `bash` and `powershell` children do not inherit `*_API_KEY` or `CODIE_*TOKEN*` variables unless the user
  opts in.
- Provider request and response bodies are logged only at `trace` level with `Authorization` redacted.
- Recorded fixtures require an explicit `--record` feature and environment opt-in; CI never records.

## Threat model

In scope:

- Accidental destructive tool execution.
- Secret leakage through logs, child processes, session files, or exports.
- Untrusted project resources (`.codie/`, `AGENTS.md`, skills) influencing the agent.
- Supply-chain compromise of dependencies or release artifacts.
- Malicious extension processes.

Out of scope, with documented guidance:

- OS-level sandboxing. Use containers or VMs; codie does not claim to be a sandbox.
- Prompt injection from repository content. Mitigations exist, guarantees do not.
- A user who intentionally runs with an allow-all policy on an untrusted repository.

## Supply chain and releases

Dependencies are locked and audited with `cargo deny` (including RustSec advisories), `cargo audit` locally,
and `cargo machete`. The workspace forbids
`unsafe` outside audited platform shims. Release artifacts are signed, accompanied by SHA256 checksums and an
SBOM, and built from the pinned toolchain. Coordinated disclosure uses private GitHub advisories and the
security contact documented in `SECURITY.md`, with a 90-day window.

## Privacy

There is no telemetry by default. Session files are local. Provider requests go only to the configured base URL,
and a diagnostic command prints the effective endpoints. Exports warn when output may contain secrets.

## Extensions

Extensions are separate processes speaking JSON-RPC over stdio. They cannot mutate the transcript directly,
must go through the permission policy for tool calls, and inherit no secrets by default. Their environment is
cleared down to an allowlist, so provider API keys and `TOKEN` variables never reach them. A hung or crashing
extension is isolated and killed with its process group without hanging the agent.

The process boundary is not a sandbox. Extension code runs with the user's privileges and can read files or
start processes on its own; the host permission engine only protects host tool calls. Installing an extension
or trusting a project with `.codie/extensions` is therefore a security decision. Project extensions never load
until the project is trusted, and `--extension` is explicit consent for one run.

The normative extension requirements are `EXT-001`..`EXT-016` in
[`specs/extensions/0001-jsonrpc-hooks.md`](../../specs/extensions/0001-jsonrpc-hooks.md). Permission
requirements are `SEC-001`..`SEC-008` in [`PLAN.MD`](../../PLAN.MD) §6.13 and
[`specs/security/0001-permissions.md`](../../specs/security/0001-permissions.md).

## MCP servers

MCP servers are separate processes or remote endpoints. Stdio children receive a sanitized environment: only
process plumbing such as `PATH`, `HOME`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, and `TZ` is forwarded, plus values the
user lists explicitly in `env`. Provider keys and `TOKEN` variables do not leak by default.

`${VAR}` references in `env` and HTTP headers expand at connect time. A missing variable skips that server rather
than sending an empty credential. Status commands never print resolved header or environment values; literal
values are redacted. Project MCP configuration at `.codie/config.toml` loads only after the project is trusted,
and MCP tool output is untrusted data with the same policy as extension output. MCP tools are mutating by default,
so headless runs deny them unless the wire name is allowlisted.

OAuth access and refresh tokens live in `<data dir>/mcp-auth.json` with mode `0600`, keyed by
server name and resource origin. They are never written to `config.toml`, returned by status
commands, or included in error messages.

The normative MCP requirements are `MCP-001`..`MCP-026` in
[`specs/mcp/0001-client.md`](../../specs/mcp/0001-client.md).
