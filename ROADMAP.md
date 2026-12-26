# Roadmap

codie is built in gated phases. Each phase ends with a demoable, installable artifact and a tagged pre-release.
No phase starts before the previous phase's exit criteria are met. Durations are planning bounds for one
full-time engineer, not commitments; the exit criteria are the real gate.

**Current status: `1.0.1` released.** Phase 7 hardening continues: signing, notarization, SBOM, fuzzing, and the
full terminal matrix remain open. `0.1.0` shipped the
headless core, `0.2.0` the interactive app, `0.3.0` full-fidelity sessions, `0.4.0` customization and trust,
`0.5.0` RPC and export, `0.6.0` the TUI refresh, and `0.7.0` the out-of-process extension protocol, hooks,
manifests, custom tools and commands, and Python and TypeScript examples. `0.7.1` refined `/update`, and
`0.8.0` added rich edit/write previews, collapsed reasoning, `Esc`/`/stop` cancellation, a context meter and
`/usage`, permission review previews, tool navigation, folded turns, and session picker previews.
`0.9.0` adds a Windows x64 preview build, the `powershell` tool, the one-command PowerShell installer,
and the Windows preview documentation set, plus a fix for session directories on Windows.
`0.9.1` adds Google Gemini, the codie-vs-opencode benchmark suite, text selection and clipboard copy,
additional themes, and the refreshed permission overlay.
`0.9.2` adds project memory (`CODIE.MD`, `/init`, and the `project_memory` tool), Ctrl+V clipboard image
attachments, full-width Markdown tables, and live `/theme` previews. `0.9.3` adds the provider registry, TUI
`/connect` and key validation, 22 additional providers, live OpenAI-compatible model catalogs, keyless local
providers, and persisted provider/model selection. `0.9.4` adds subagent delegation with personas and live child
activity, RPC v2 interactive permissions, a per-entry TUI transcript cache, shared context estimates, and a 7 KiB
project-memory entry cap. `0.9.5` brought subagent delegation to RPC and GUI clients, attributed child permission
requests to the asking agent, and moved the project to MIT-only licensing. `0.9.6` adds MCP client support for
stdio and Streamable HTTP servers, header and OAuth authentication, live tool refresh, and the `codie mcp`
management commands. `1.0.0` adds explicit Plan mode and session branching over RPC and introduces the desktop
app preview. `1.0.1` adds desktop voice prompts, read-aloud, redesigned settings, generated themes, and editor
tools, and honors saved models outside the bundled catalog. Signing, notarization, SBOM, fuzzing, and the full
terminal matrix remain open after `1.0.1`.

## Phase summary

| Phase | Focus | Duration | Cumulative | Artifact | Status |
|---|---|---|---|---|---|
| 0 | Foundations: workspace, CI, spec framework, OSS files | 1 week | 1 week | repository + CI | Complete |
| 1 | Headless core: providers, loop, tools, sessions, print/JSON | 3 weeks | 4 weeks | `0.1.0` — `codie -p` works | Complete |
| 2 | Interactive TUI: streaming render, editor, themes, steering | 3 weeks | 7 weeks | `0.2.0` — interactive agent | Complete |
| 3 | Sessions at full fidelity: resume, fork, compaction, picker | 2 weeks | 9 weeks | `0.3.0` — resume/fork/compact | Complete |
| 4 | Customization and trust: skills, templates, `SYSTEM.md`, images | 2 weeks | 11 weeks | `0.4.0` — skills/templates/trust | Complete |
| 5 | Protocols and polish: RPC, schemas, export, performance | 2 weeks | 13 weeks | `0.5.0` — RPC/export | Complete |
| 6 | Extensions: JSON-RPC protocol, hooks, manifests, examples | 3 weeks | 16 weeks | `0.7.0` — extension protocol | Complete |
| 7 | Release hardening: macOS matrix, signing, notarization, fuzzing | 2 weeks | 18 weeks | `1.0.0` | In progress |

## Phase 0: Foundations

Goal: a repository that can accept code safely.

- Workspace skeleton, pinned toolchain, shared lints, formatting and clippy configuration.
- Error model with stable codes, tracing setup, and feature flags.
- Spec framework: tree, template, `xtask spec-check`, ADR and RFC templates.
- CI: one workspace build job on macOS x64; the full format/lint/test/spec/docs/machete/deny suite runs
  locally via `cargo xtask ci` and before releases.
- OSS files and documentation skeleton.
- `codie-testkit`: fake provider, temporary-home harness, `#[spec]` macro, snapshot helpers.

Exit criteria (met 2026-11-11): `cargo xtask ci` green on macOS x64; arm64 verified locally; a 1.22 MiB `codie --version`
binary builds; the spec template and three accepted specs (45 requirements) exist.

## Phase 1: Headless core

Goal: `codie -p "..."` performs real multi-step coding work.

Status: complete 2026-11-11.

- OpenAI-compatible adapter for DeepSeek and OpenRouter, including SSE, retries, and error mapping.
- Bundled model catalog and `codie models`.
- Auth through environment variables, `auth.json`, and `--api-key`.
- Message model, event stream, agent loop with a turn budget.
- Tools: `read`, `write`, `edit`, `bash`, with truncation, process-group kill, and timeout.
- Session create, append, and resume; system-message persistence.
- Prompt assembly with preamble, tools, rules, project context, and cwd.
- Print mode and JSON event mode.
- Permission policy v0: non-interactive deny for mutating tools unless allowed.

Exit criteria (met 2026-11-11): a fake-provider end-to-end refactor scenario with a transcript snapshot; live
smoke runs against DeepSeek and OpenRouter; JSON output validated against `schemas/json-events.schema.json`;
documented exit codes including signals; 89.07 / 88.89 / 86.73 percent line coverage in `core`, `ai`, and
`tools`; 12 accepted specs and 92 requirements covered by named tests.

## Phase 2: Interactive TUI

Goal: the primary human experience.

Status: complete 2026-11-11.

- ratatui app with an alternate-screen transcript, fixed editor dock, and footer.
- Streaming assistant text, thinking blocks, and stateful tool blocks with inline diff colors.
- Multiline editor with grapheme movement, history, undo/redo, kill/yank, paste markers, and completion.
- Steering and follow-up queues, permission prompts, slash commands, themes, keybindings, and plain mode.
- PTY restore tests and a 5,000-token streaming benchmark.

Exit criteria (met 2026-11-11): 5,000 tokens over 60 frames render in under 40 ms (0.4–0.6 ms per frame); PTY tests
verify terminal restore on SIGINT and SIGTERM; plain mode is append-only; `SPEC-TUI-001` is accepted with all ten
requirements tested.

## Phase 3: Sessions at full fidelity

Goal: never lose work; branch and compact confidently.

Status: complete 2026-11-12; released as `0.3.0`.

- Tree sessions with persisted branch markers, `--continue`, `--resume`, `--session`, `--fork`, `--clone`, and
  `--no-session`.
- `/tree`, `/fork`, `/clone`, `/name`, `/export`, and an interactive picker with search, sort, rename, and delete.
- Compaction with a fixed summary structure, a safe cut point, a retained recent tail, automatic threshold
  triggering, and one-shot overflow recovery.
- Token estimation and a context percentage in the footer.
- Read-only `codie sessions list/show/export`.
- Session format v1 freeze, a read-time migration harness, a property test for tree operations, a 10k-entry
  resume benchmark, and a SIGKILL mid-stream recovery test.

Exit criteria (met 2026-11-12): random sequences of appends, branches, edits, and compactions reopen to the same
projection; resume after `kill -9` loses at most the in-flight partial message; 10k-entry resume is under 150 ms;
the format is documented and announced as stable for 1.x.

## Phase 4: Customization and trust

Goal: make it the user's agent without trusting the repository by default.

Status: complete 2026-11-12; released as `0.4.0`.

- Read-only search tools `grep`, `find`, and `ls` with `.gitignore` semantics.
- Skills, prompt templates, `SYSTEM.md`/`APPEND_SYSTEM.md`, and `--system-prompt`/`--append-system-prompt`.
- Project trust with `--approve` and `trust.toml`; untrusted `.codie/` resources never load.
- `@file` attachments and image inputs sent as `image_url` data URLs.
- `web_fetch` with SSRF guards, redirect, byte, and time limits.
- `/reload` for skills and templates, and `codie config set/path/edit`.

Exit criteria (met 2026-11-12): skill and template conformance fixtures cover discovery, overrides, and command
expansion; trust-bypass tests prove untrusted `.codie/` contributes nothing and malformed trust files fail closed;
the image path is covered end to end by a fake-provider test that inspects the recorded request body (`PRMPT-010`, `PROV-023`).

## Phase 5: Protocols and polish

Goal: automation and sharing.

Status: complete 2026-11-12; released as `0.5.0`.

- RPC mode (`--mode rpc`) with prompt, steer, follow-up, abort, session inspection, model and thinking changes,
  compaction, HTML export, and orderly shutdown.
- Published schemas generated from `codie-protocol` types with `cargo xtask schemas [--check]`.
- Self-contained HTML transcript export for sessions, the TUI, and RPC.
- `/copy`, `/debug`, local crash reports, and checksum-verified `codie update` / `/update`.
- `cargo xtask perf` gates binary size, startup p95, and idle RSS.
- An example Python RPC client in `examples/rpc-client`.

Exit criteria (met 2026-11-12): the RPC conformance suite covers the command matrix, prompt streaming, HTML
export, EOF, and signal shutdown; `examples/rpc-client` is in the repository; release-build budgets pass at
10.3 MB binary size, 8 ms startup p95, and 5.5 MB idle RSS.

## 0.6.0: TUI polish

Status: complete 2026-11-12; released as `0.6.0`.

- OpenCode-inspired dark and light palettes with dedicated colors for surfaces, interactive elements, borders,
  markdown, syntax, diffs, and states.
- Semantic theme tokens that custom TOML themes can override, with backward-compatible fallbacks.
- A `Codie!` startup banner with a narrow-terminal fallback.
- Richer markdown rendering for headings, strong text, emphasis, inline code, links, quotes, lists, and rules.
- Syntax highlighting for comments, strings, numbers, keywords, and function calls.
- A README screenshot of the interactive app.

This is an interim release after Phase 5. Phase 6 (extensions) now targets `0.7.0`.

## Phase 6: Extensions

Status: complete 2026-11-13; released as `0.7.0`.

- `codie-ext` JSON-RPC 2.0 protocol over stdio, versioned by protocol version 1.
- Process supervision, capability negotiation, hook and tool timeouts, and process-group termination.
- Hook points: `session_start`, `session_shutdown`, `before_agent_start`, `context`, `before_tool_call`,
  `after_tool_call`, `turn_end`, and `user_submit`.
- Custom tools, custom slash commands, custom extension flags, and structured render hints.
- Extension discovery from user config, trusted project roots, and `--extension`; `--no-extensions` and a
  disabled-name list.
- Sanitized child environments with no provider keys or tokens.
- Python and TypeScript SDKs, plus `todo`, `plan-mode`, and `subagent-lite` examples.
- Generated extension manifest, protocol, and hook schemas.

Exit criteria (met 2026-11-13): protocol spec and conformance tests pass; the Python and TypeScript examples
run against the same protocol; a hung extension is killed without hanging the agent.

## Next: project memory

Status: in progress (unreleased).

- `CODIE.MD` project notebook loaded into every prompt as `<project_memory>`, capped and labelled as data.
- `/init` scaffolds `PLAN.MD` and `CODIE.MD`; the prompt rules make the model do the same for new projects.
- `project_memory` tool: section-scoped appends, deduplication, credential redaction, atomic writes.
- `/reload` refreshes the memory block in place through a session context edit.
- Ctrl+V clipboard image paste, quoted and space-escaped attachment paths, and a path-safe command palette.

## Later phases

- **Phase 7:** macOS terminal and packaging matrix, signing, notarization, fuzzing, SBOM, 1.0 release.
  `0.9.0` lands the Windows x64 preview, the PowerShell tool and installer, and the Windows preview
  documentation; `1.0.0` ships the stable release. Signing, notarization, SBOM, fuzzing, and the full terminal
  matrix remain open.

Full scope, tasks, and exit criteria are in [`PLAN.MD`](PLAN.MD) §8. Platform tiers are in
[`docs/src/platforms.md`](docs/src/platforms.md). Scope changes require an RFC; phase changes require maintainer
approval recorded in [`docs/adr/`](docs/adr/).
