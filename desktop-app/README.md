<p align="center">
  <img src="../assets/codie.svg" alt="Codie logo" width="112" height="112">
</p>

<h1 align="center">Codie Desktop</h1>

<p align="center">
  <strong>A native desktop client for Codie — Rust bridge, Tauri 2 shell, React UI.</strong>
</p>

<p align="center">
  <a href="https://www.rust-lang.org/"><img alt="Rust 1.91" src="https://img.shields.io/badge/Rust-1.91-000000?style=for-the-badge&logo=rust&logoColor=white"></a>
  <a href="https://tauri.app/"><img alt="Tauri 2.12" src="https://img.shields.io/badge/Tauri-2.12-24C8DB?style=for-the-badge&logo=tauri&logoColor=white"></a>
  <a href="https://react.dev/"><img alt="React 19" src="https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black"></a>
  <a href="https://www.typescriptlang.org/"><img alt="TypeScript 5.9" src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=for-the-badge&logo=typescript&logoColor=white"></a>
  <a href="https://vite.dev/"><img alt="Vite 7" src="https://img.shields.io/badge/Vite-7-646CFF?style=for-the-badge&logo=vite&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://nodejs.org/"><img alt="Node 22" src="https://img.shields.io/badge/Node-22-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white"></a>
  <a href="https://pnpm.io/"><img alt="pnpm 10" src="https://img.shields.io/badge/pnpm-10-F69220?style=for-the-badge&logo=pnpm&logoColor=white"></a>
  <img alt="Platform: macOS 13+" src="https://img.shields.io/badge/platform-macOS%2013%2B-111827?style=for-the-badge&logo=apple&logoColor=white">
  <img alt="Version: 0.1.0 preview" src="https://img.shields.io/badge/version-0.1.0%20preview-F59E0B?style=for-the-badge">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-6E4AFF?style=for-the-badge">
</p>

Codie Desktop is a native desktop client for [Codie](../README.md). It pairs a thin Rust bridge over
`codie --mode rpc` with a React/TypeScript UI rendered in a Tauri 2 webview. It is not a terminal
emulator.

> **Preview status** — the app covers a full chat loop with tool cards, diffs, approvals, and a
> markdown transcript; attachments, `@` file mentions, `/` commands, and inline charts/screenshots;
> searchable, resumable, renameable, and exportable sessions; editable settings; optional Changes,
> Files, Terminal, and Inspector panes with persisted layouts; a resizable sidebar; Plan/Build
> switches; and a first-run wizard that detects the CLI, picks a workspace, and configures a
> provider, API key, model, and thinking level.

## Highlights

- **Chat and tooling** — streaming markdown transcripts, tool cards with diffs and ANSI output,
  approval prompts, Plan/Build modes, and subagent delegation cards.
- **Workspace shell** — tabbed editor with markdown/image previews, Changes review with line
  comments, lazy Files tree, native PTY Terminal, and session Inspector.
- **Native integrations** — voice prompts with local capture and OpenRouter transcription, read-aloud
  output via macOS `say`, provider/model settings, and multiple independent windows.
- **Bring your own sidecar** — point the app at any `codie` binary with `CODIE_DESKTOP_BIN`, or use
  the bundled `scripts/fake-sidecar.py` for offline UI development.

## Screenshots

<p align="center">
  <img src="../assets/desktop.png" alt="Codie Desktop showing the session sidebar, chat home, files pane, and inspector" width="1000">
</p>

<p align="center">
  <img src="../assets/desktop-settings.png" alt="Codie Desktop Settings dialog on the Models &amp; Provider pane" width="1000">
</p>

## Requirements

- macOS 13 or newer
- Xcode Command Line Tools
- Rust 1.91.0 — pinned in [`rust-toolchain.toml`](./rust-toolchain.toml); Tauri 2.12 requires 1.90+
  (the repository root pins 1.88 for the CLI workspace)
- Node 22 and pnpm 10
- A `codie` binary: build one with `cargo build -p codie-cli` at the repository root

## Develop

```bash
cd desktop-app
pnpm install
pnpm tauri dev
```

The bridge resolves the CLI in this order:

1. `CODIE_DESKTOP_BIN=/absolute/path/to/codie`
2. `../../target/debug/codie`, then `../../target/release/codie` (development builds)
3. `codie` next to the app executable (bundled builds)
4. `codie` on `PATH`

Development builds prefer the repository `target/`; when neither debug nor release exists, a stale
copy beside the app can be picked up instead. After changing the RPC protocol, rebuild the CLI
(`cargo build -p codie-cli`) and restart the app, or point `CODIE_DESKTOP_BIN` at the fresh binary.
The composer footer shows the sidecar version that is actually running.

Use `CODIE_DESKTOP_WORKSPACE=/path/to/repo` to override the workspace prefilled in the top bar.

### Fake sidecar (no provider)

`scripts/fake-sidecar.py` speaks the RPC protocol and replays a deterministic transcript: a long
streaming markdown response, an `edit` diff, a failing shell card with ANSI output, a `write` preview,
and three permission requests (allow once / always / deny), followed by a closing summary. Use it to
check rendering, the permission queue, and the frame budget without credentials:

```bash
CODIE_DESKTOP_BIN="$PWD/scripts/fake-sidecar.py" \
CODIE_DESKTOP_CLI="$PWD/../target/debug/codie" \
pnpm tauri dev
```

`CODIE_DESKTOP_CLI` is only used to list models (`codie models --json`). Sessions are read
directly from the session store, so the real session list keeps working while the agent is the
fixture.

Connect to any workspace and send one prompt; the scripted run starts immediately. Stop aborts the
stream, and steer/follow-up messages are acknowledged and echoed.

## Build a bundle

`pnpm tauri build` compiles the webview, the Rust shell, and bundles
`src-tauri/binaries/codie-<target-triple>` as the sidecar. That directory is gitignored, so build
and copy the CLI first:

```bash
# 1. sidecar for the host target
cargo build --release -p codie-cli
mkdir -p desktop-app/src-tauri/binaries
cp target/release/codie \
  "desktop-app/src-tauri/binaries/codie-$(rustc -vV | sed -n 's/^host: //p')"

# 2. app and DMG
cd desktop-app
pnpm install
pnpm tauri build
```

Outputs:

- `src-tauri/target/release/bundle/macos/Codie.app`
- `src-tauri/target/release/bundle/dmg/Codie_0.1.0_<arch>.dmg`

The bundle is ad-hoc signed but not notarized. Remove the quarantine flag before the first launch:

```bash
xattr -dr com.apple.quarantine /Applications/Codie.app
```

For a universal2 build, build the sidecar for both architectures, merge it, then build the app:

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
cargo build --release -p codie-cli --target aarch64-apple-darwin
cargo build --release -p codie-cli --target x86_64-apple-darwin
lipo -create \
  target/aarch64-apple-darwin/release/codie \
  target/x86_64-apple-darwin/release/codie \
  -output desktop-app/src-tauri/binaries/codie-universal-apple-darwin

cd desktop-app
pnpm tauri build --target universal-apple-darwin
```

`pnpm build` alone only produces the webview bundle in `dist/`; it does not create an app.

## Subagents

The desktop app enables delegation by default: the bridge starts `codie --mode rpc --subagents auto`, so new
sessions declare the `task` tool. A delegated run renders as a dedicated card with the agent type, description,
live turn/activity, and the final status, turns, cost, and child session. The card can stop one child or open its
session; child sessions carry a `subagent` badge in the sidebar.

Use the inspector's **Delegation** section or the command palette to switch the session between `off`, `auto`, and
`force` and to change parallelism. **Settings → Subagent delegation** controls the desktop default (on by default)
and asks for a session restart when it changes. Per-type tools, budgets, and personas stay in `config.toml` and
`.codie/agents/*.md`; see [`docs/src/subagents.md`](../docs/src/subagents.md).

## Attachments and images

Attach files with the **Attach** button, by pasting a screenshot, or by dropping files on the
composer. Images become inline `Content::Image` blocks; other files become path attachments. While a
run is active, attachments travel with Steer or Queue messages. Limits mirror the CLI: 20
attachments, 10 MiB each, 40 MiB total.

Type `@` in the composer to search workspace files (`.git`, `node_modules`, `target`, and similar
directories are skipped) and `/` to run composer commands such as `/new`, `/settings`, `/theme`, and
`/stop`.

When the agent writes an image, the transcript renders it inline:

- Markdown images resolve relative or workspace-absolute paths through the Rust `read_workspace_image`
  command; those image reads are canonicalized and confined to the workspace.
- Attachments you pick or drop may come from outside the workspace (for example a screenshot on the
  Desktop). The native picker and the OS drop are the consent step, and that is enforced: the picker
  runs in Rust, dropped paths are recorded from the OS event, and any other path outside the
  workspace is refused when the message is sent.
- PNG, JPEG, GIF, WebP, and SVG are supported for display. SVG is rendered only inside `<img>` and is
  never injected as markup; SVG attachments are sent to the model as text.
- Click any image for a lightbox with zoom, fit, Save, and Reveal.
- `write` tool cards show an image preview, with a source toggle for SVG.
- Remote `http(s)` images are not loaded; they render as a link chip.

The fake sidecar writes `.codie/fake/chart.svg` and `.codie/fake/chart.png` and embeds both in the
final message, so the renderer and lightbox can be checked without a provider.

## Voice prompts

The composer's **microphone button** (`⌘⇧D`) records the microphone and inserts the transcript into
the draft; it never sends the prompt by itself. Click it again to stop, press Esc to discard, or let it
stop at 60 seconds. While recording it expands into a live waveform pill driven by the input level,
with a duration readout and a glow along the composer.

- Capture is native (`cpal`) in the Rust bridge, so the webview never asks for microphone access.
  macOS asks for **Microphone** permission once; if it was denied, the composer says so and points at
  System Settings → Privacy & Security → Microphone.
- Transcription uses OpenRouter's `/api/v1/audio/transcriptions` with
  `microsoft/mai-transcribe-2.5`. The key comes from codie's auth store, so
  `codie auth login openrouter` configures it; `OPENROUTER_API_KEY` or `CODIE_DESKTOP_STT_KEY` also
  work. Audio is resampled to 16 kHz mono WAV, silence is trimmed, and the clip is uploaded to Azure.
  Nothing is written to disk.
- The transcript is appended to the current draft with a single space and the editor takes focus. A
  3–5 second prompt usually comes back in about a second.
- Missing keys, denied microphones, rate limits, and exhausted credits surface above the composer.

`pnpm tauri dev` runs an unbundled binary without the app's `Info.plist`, so macOS cannot show the
microphone prompt. Test voice with a bundle (`pnpm tauri build --debug --bundles app`); the permission
is tied to the signature, so reset it with `tccutil reset Microphone app.codie.desktop` after
re-signing.

## Reading messages aloud

Every finished assistant message has a **Read aloud** action next to **Copy message**. It reads the
message through macOS's built-in `say` voice; the button turns into **Stop reading** while it plays.

- Markdown is reduced to speech first: fenced code, images, tables, bare URLs, and math are dropped,
  while inline code and link labels are kept, so the reader does not dictate asterisks or URLs.
- One message plays at a time. Starting another stops the first, and quitting the app stops playback.
- Playback is local — there is no network request and no key.

## Workspace panes

The workspace is a multi-pane shell. The sidebar and chat are always present; optional panes
stack on the right and below the chat:

- **Changes** (`⌘⇧G`) — staged/unstaged review with line comments
- **Files** (`⌘⇧E`) — workspace tree; files open in main-area editor tabs
- **Terminal** (`` ⌃` ``) — per-tab shell backed by a native PTY
- **Inspector** (`⌘I`) — session details, context, delegation, and diagnostics

Use the **Panes** menu in the top bar to add or remove a pane, or close one with its `×` button.
Visibility and split sizes persist per window in `localStorage`, and the same toggles are available
from the command palette (`⌘K`) as *Show/Hide … pane* and *Reset pane layout*.

## Files and editor

The **Files** pane (`⌘⇧E`) is a lazy workspace tree. Click a folder to expand it; click a file to
open it in a tab in the **main area**, next to the **Chat** tab. The editor gets the full chat
column instead of the narrow side pane. Closing the last file returns to Chat.

- The tree skips `.git`, `node_modules`, `target`, `dist`, and similar build directories. Dotfiles
  are shown, so `.env`, `.github`, and `.codie` are reachable. Git-ignored entries are hidden by
  default; the eye button in the pane header shows them.
- Open editor tabs and the active tab persist per workspace; expanded folders and ignored visibility
  persist separately. Undo history, selection, and scroll position are kept per tab, including while
  you switch back to Chat.
- Each tab tracks unsaved changes with a dot; `⌘S` or **Save** writes the file, and **Reveal** opens
  it in the platform file manager. **Undo/Redo** buttons mirror `⌘Z` / `⇧⌘Z` (`⌘Y` also redoes).
- `⌘F` finds and replaces in the current file, `⌘G` jumps to the next match, and `⌘L` goes to a
  line. `⌘D` selects the next occurrence, and `⌘⇧L` selects all matches.
- Code folds from the gutter or with `⌥⌘[` / `⌥⌘]`; the editor suggests words from the file as you
  type, and Alt-drag makes a rectangular selection.
- The status line shows `Ln/Col`, language, indentation, line endings, and file size. **Wrap** or
  `⌥Z` soft-wraps long lines, persisted per workspace.
- Settings → Editor can trim trailing whitespace and ensure a final newline on save. Files keep
  their original LF/CRLF line endings when written.
- JSON files get inline parse diagnostics (wavy underline) as you edit.
- Text reads are capped at 2 MiB and rejected when the file looks binary or is not UTF-8. Large or
  binary files show an error with **Reveal** instead of opening the editor.
- PNG, JPEG, GIF, WebP, and SVG files open as an **image preview** tab (click to open the lightbox
  with zoom, fit, Save, and Reveal) instead of an error page.
- Markdown files (`.md`, `.mdx`, `.markdown`) get **Preview** and **Split** toggles that render the
  buffer with the same renderer as the transcript, including math, tables, and workspace images.
- Writes are canonicalized inside the workspace and staged beside the target before being renamed,
  so a failed save cannot truncate the file. If the file changed on disk after it was opened,
  saving reports the conflict and offers **Reload** or **Overwrite**; clean tabs reload when the
  window refocuses.
- When VS Code is installed, **VS Code** saves the file and opens it at the cursor line. Otherwise
  the button is hidden and the built-in editor remains the default. Settings shows detection status,
  and `CODIE_VSCODE_BIN` can point at a specific `code` executable.
- Clicking **Open** on a path in a tool card opens it in a main-area editor tab.
- **Ask** (or `⌘↵`) seeds the composer with the selection, file, and line range; **Context** inserts
  an `@path` mention; **Copy** copies `path` or `path:start-end`.
- When the agent finishes `edit`/`write` on an open file, clean buffers reload immediately and
  dirty buffers show **Agent changed this file** with Reload / Keep mine. The tree and Changes pane
  refresh at the same time.
- **Diff** shows unsaved changes and **HEAD** shows changes against the last commit; clicking a line
  number jumps back to the editor. A change gutter marks added, changed, and removed lines against
  HEAD as you type.
- **Comment** anchors a review comment to the selection or current line; comments appear inline and
  in the Changes pane, and **Send review** sends them as one prompt.
- Closing a tab with unsaved changes asks for confirmation; closing the Files tree does not discard
  open editor tabs.

## Changes and review

The **Changes** pane (`⌘⇧G`) lists changed files for the selected scope and shows a side-by-side
diff for the selected file.

- **Unstaged** covers working-tree edits and untracked files; **Staged** covers the index.
- Each row shows the file name, directory, Git status, and added/removed line counts.
- Click any line with a number to leave a review comment. Comments are anchored to the file side
  (`old` or `new`) and line, show inline under the line, and can be edited or removed.
- **Send review** batches every comment across files and scopes into one prompt. If a run is active,
  the review is queued as a follow-up; otherwise it starts a prompt.
- The list refreshes when the pane opens, when a run settles, when Git state changes, when the Files
  pane saves a file, and from the refresh button.

Comments are anchored by line number, so they do not follow code that moves after the diff is
regenerated. Staging, unstaging, committing, and discarding files are not in this phase.

## Terminal

The **Terminal** pane (`` ⌃` ``) opens a login shell in the workspace, backed by a native PTY
(`portable-pty`) and rendered with xterm.js.

- One shell per tab; inactive tabs keep their shells running.
- The shell inherits the app environment with `TERM=xterm-256color` and truecolor, a 5,000-line
  scrollback, and the workspace as its working directory.
- **Restart** replaces the shell; closing the pane stops it. Closing the tab, window, or app kills
  the PTY and its child.
- The xterm bundle is lazily loaded the first time the pane opens.
- macOS and Linux use `$SHELL` (falling back to `/bin/zsh`); Windows uses PowerShell.

## Plan and Build modes

The composer’s **Plan** switch starts off (Build). Turn it on (or press `⌘⇧P`) to enter **Plan**:

- Only read-only tools run. `write`, `edit`, shell commands, and delegation are refused with a
  plan-mode tool error, and the model is told to inspect the repository and present a plan.
- Plan mode is independent of the permission mode. While it is on it overrides auto-approve; turning
  it off restores the previous `ask`/`allow` behavior.
- The switch is unavailable during an active run or pending approval, and a new session resets to
  Build. The composer placeholder changes to a planning prompt.
- The mode is implemented over RPC (`set_plan_mode`, `plan_mode` in `get_state`), so other clients
  can use it too.

## Settings

`⌘,` opens a macOS-style settings sheet with a category sidebar: **General** (appearance, binary,
locations), **Models & Provider**, **Voice**, **Subagents**, **Extensions**, **Editor**, and
**Advanced**. Each pane groups related rows in inset cards; switches take effect immediately, while
panes with editable fields keep their own **Save** button and disable it until something changes. The
sheet remembers the last pane, closes with Escape or Done, and arrow keys move between categories.

## Model changes

Settings → **Model** has an **Apply to** selector that decides where a provider and model
selection is recorded.

**Default for every tab (`config.toml`)** — the existing behavior. A model-only change switches the
running session in place over RPC (`set_model`) and then writes `default_model`, so the next launch
agrees. The sidecar is not restarted, so the transcript, queued follow-ups, pending approvals, plan
mode, and permission mode all survive.

- The switch is refused while a run is active or an approval is pending; nothing is persisted then.
- The live switch happens first, so a rejected switch leaves `config.toml` untouched. If the write
  fails afterwards, the session keeps the new model and settings says the save failed.
- Base URL and extension changes still restart.

**This workspace only** — the selection is stored per workspace in the webview and passed to that
tab's sidecar as `--provider` / `--model`. Nothing is written to `config.toml`, so other tabs, other
windows, and the CLI keep their own selection.

- A model-only change still switches live; only the recording target changes.
- A **provider** change needs a new process (`set_model` refuses it), so it restarts *this tab only*,
  resuming the same session. Other tabs are untouched. In-flight approvals, queued follow-ups, plan
  mode, and permission mode are lost, exactly as on any restart.
- Switching the scope back to the default clears the override and restarts the tab so it picks up
  `config.toml` again.
- Two tabs on the same workspace share one stored override, because a workspace is the identity the
  override is keyed by.

## Multiple windows

Use **File → New Window** (`⌘⇧N`) or the command palette’s **New window** action. Each window is
independent: it owns its own `codie --mode rpc` sidecar, session, transcript, approvals, and workspace.
A new window opens the same workspace as the window it came from, starts a fresh session, and
connects immediately; switch workspaces from the top-bar menu. Closing a window stops only its
sidecar. Menu commands are routed to the focused window only.

## Checks

```bash
pnpm typecheck                          # TypeScript
pnpm test                               # reducer and diff unit tests (Vitest)
pnpm build                              # production webview bundle
pnpm tauri build                        # full .app/.dmg (see Build a bundle)
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets

# from the repository root: refresh generated wire types (checked with --check)
cargo xtask bindings
```

`src-tauri/tests/bridge.rs` drives a fake Python sidecar, so supervision, framing, and shutdown are
tested without credentials or network.

## Layout

```
src/                     React UI
  components/            top bar, sidebar, composer, details
  features/chat/         transcript reducer, message and tool views
  features/permissions/  approval queue, previews, queue helpers
  lib/ipc.ts             typed Tauri command/channel client
  lib/bindings/          TypeScript generated from codie-protocol by ts-rs
  lib/highlight.ts       lazy Shiki highlighter (own chunk)
  lib/windows.ts         new-window creation
  lib/workspaces.ts      recent workspace persistence
src-tauri/src/
  bridge.rs              sidecar supervisor, handshake, JSONL framing
  commands.rs            the only IPC surface exposed to the webview
  lib.rs                 Tauri app, managed state, shutdown hook
```

## Known limitations

- The transcript is not virtualized yet; very large resumable sessions may need it.
- Code blocks render as plain text while a response streams and highlight once the message ends.
- One sidecar per tab: switching workspaces or sessions inside a tab restarts it; tabs keep
  independent sidecars and terminals.
- Idle shutdown keeps the transcript but disconnects after 30 minutes without activity.
- Terminal output streams without webview backpressure; a process that floods stdout can outrun
  rendering. Closing the Terminal pane stops that tab's shell; inactive tabs keep theirs.
- Provider, base URL, and extension changes require a session restart; settings shows the
  banner and can restart in place. A model-only change applies to the running session and does
  not restart it. With a workspace-scoped selection, a provider change restarts only that tab.
- A provider cannot be switched without a restart: `set_model` refuses it over RPC, so a live
  provider switch would need a protocol change.
- Workspace overrides are keyed by workspace path, so two tabs on the same workspace share one.
- No Developer ID signing, notarization, or auto-update; local builds are ad-hoc signed and need the
  quarantine flag removed manually (M7b).
