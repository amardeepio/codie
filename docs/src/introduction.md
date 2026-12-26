# Introduction

`codie` is a terminal-first coding agent written in Rust. It reads and edits files, runs commands, and works
through multi-step tasks with a language model, while keeping a durable, append-only record of everything that
happened. It is a deliberate reimplementation of the architecture proven by [`pi`](https://github.com/earendil-works/pi),
with a Rust core, a stricter safety posture, and an explicit provider registry.

## Status

**Current release (`1.0.1`).** The workspace, the error model, the test harness, and the
documentation and specification baseline are in place, and the agent runs end to end. Phase 1 added the headless
core (`codie -p "..."`, `--mode json`), Phase 2 the interactive terminal app, Phase 3 full-fidelity sessions,
Phase 4 customization and trust, Phase 5 RPC mode, generated schemas, HTML export, update checks, and the
performance gate, and Phase 6 out-of-process extensions with hooks, custom tools and commands, and generated
schemas. The `0.6.0` release refreshed the terminal UI, `0.7.0` added the extension protocol plus an
OpenRouter coding-model catalog and in-session `/provider` switching, `0.8.0` added rich edit/write previews,
collapsed reasoning, `Esc`/`/stop` cancellation, a context meter and `/usage`, permission review previews, tool
navigation, folded turns, and session picker previews, and `0.9.0` adds Windows x64 preview packaging, a
PowerShell tool, the one-command Windows installer, and the Windows preview documentation set. `0.9.1` adds
Google Gemini, the codie-vs-opencode benchmark suite, text selection and clipboard copy, additional themes, and
the refreshed permission overlay. `0.9.2` adds project memory (`CODIE.MD`, `/init`, and the `project_memory`
tool), Ctrl+V clipboard image attachments, full-width Markdown tables, and live `/theme` previews. `0.9.3` adds
a 25-provider registry, TUI `/connect` and key validation, live OpenAI-compatible model catalogs, keyless local
providers, and persisted provider/model selection. `0.9.4` adds subagent delegation with personas and live child
activity, RPC v2 interactive permissions, incremental TUI transcript layout, and a 7 KiB project-memory entry cap.
`0.9.5` adds RPC-mode subagent delegation for GUI clients, scopes child permissions to the asking agent, and
moves the project to MIT-only licensing. `0.9.6` adds the MCP client for stdio and Streamable HTTP servers,
header and OAuth authentication, live tool refresh, and the `codie mcp` management commands. `1.0.0` adds explicit
Plan mode and session branching over RPC and introduces the desktop app preview. `1.0.1` adds desktop voice
prompts, read-aloud, redesigned settings, generated themes, and editor tools, and honors saved models outside
the bundled catalog. See the
[roadmap](roadmap.md), [RPC mode](rpc.md), [configuration](configuration.md), and
[`ROADMAP.md`](../../ROADMAP.md).

## What it will do

- Run headless with `codie -p "..."` for scripts and CI, or interactively in a terminal UI.
- Use any of 25 hosted or local providers through one OpenAI-compatible adapter with per-provider compatibility flags.
- Execute a small, well-specified tool set: `read`, `write`, `edit`, `bash` (or `powershell` on Windows),
  `grep`, `find`, `ls`, and `web_fetch`.
- Persist sessions as an append-only JSONL tree that supports resume, fork, and compaction.
- Stream assistant output as events so the UI and the session store consume the same source of truth.
- Support out-of-process extensions over JSON-RPC without loading foreign code into the core.

## Design principles

1. **Spec-first.** Behavior is defined by requirement IDs in `specs/`, and every `MUST` has a named test. No
   feature without a spec.
2. **Safe by default.** Read-only tools are allowed; mutating tools ask interactively and are denied in
   headless mode unless explicitly allowed. The policy engine is the control point, not path sandboxing.
3. **Provider discipline.** Two providers at launch, one adapter, recorded-fixture conformance. Breadth is
   added only when it can be tested.
4. **Small core, extension surface at the edges.** The loop, message model, and tool contract stay minimal;
   skills, templates, themes, and hooks layer on top.
5. **The transcript is the prompt.** System prompt and tool declarations are persisted and replayed. There is
   no hidden prompt state that can drift from history.
6. **Sessions are truth.** History is append-only. Fork, compaction, and context edits never rewrite the file;
   a projection derives what the model sees.

## Non-goals for v1.0

Plan mode and the desktop client are previews rather than v1.0 commitments. OAuth login, built-in
sandboxing, remote MCP OAuth and LSP, additional native provider adapters, image generation, and
Windows as a tier-1 platform remain out of scope. Subagent delegation is post-1.0 (`PLAN.MD` §12.7).
These are scoped in `PLAN.MD` §1.2, §12.6, and §12.7.

## Where to go next

- [Architecture](architecture.md) for the crate graph and runtime model.
- [Specifications](specs.md) for the requirement process and the accepted specs.
- [`PLAN.MD`](../../PLAN.MD) for scope, phases, and the decision log.
- [`CONTRIBUTING.md`](../../CONTRIBUTING.md) to build and contribute.
