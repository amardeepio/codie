import { Channel, invoke } from "@tauri-apps/api/core";
import type { RpcFeature } from "./bindings/RpcFeature";
import type { ServerRecord } from "./protocol";

export interface SessionInfo {
  sessionId: string;
  cwd: string;
  protocol: number;
  /** Capabilities the sidecar advertised; empty for older sidecars. */
  features?: RpcFeature[];
  resumed: boolean;
  /** True when the session file already exists and can be resumed. */
  persisted: boolean;
}

export interface WorkspaceDefaults {
  cwd: string;
  home: string;
}

export type BridgeEvent =
  | { kind: "record"; record: ServerRecord }
  | { kind: "stderr"; line: string }
  | { kind: "closed" }
  | { kind: "error"; message: string };

export interface SessionHandlers {
  onRecord(record: ServerRecord): void;
  onStderr(line: string): void;
  onClosed(): void;
  onError(message: string): void;
}

export async function fetchWorkspaceDefaults(): Promise<WorkspaceDefaults> {
  return invoke<WorkspaceDefaults>("initial_workspace");
}

export type SubagentMode = "off" | "auto" | "force" | "once";

export async function startSession(
  tab: string,
  workspace: string,
  resume: string | null,
  subagents: SubagentMode,
  subagentParallel: number | null,
  handlers: SessionHandlers,
  provider: string | null = null,
  model: string | null = null,
): Promise<SessionInfo> {
  const channel = new Channel<BridgeEvent>();
  channel.onmessage = (event) => {
    switch (event.kind) {
      case "record":
        handlers.onRecord(event.record);
        break;
      case "stderr":
        handlers.onStderr(event.line);
        break;
      case "closed":
        handlers.onClosed();
        break;
      case "error":
        handlers.onError(event.message);
        break;
    }
  };
  return invoke<SessionInfo>("start_session", {
    tab,
    workspace,
    resume,
    subagents,
    subagentParallel,
    provider,
    model,
    onEvent: channel,
  });
}

/** One attachment sent with a prompt, steer, or follow-up. */
export type AttachmentInput =
  | { kind: "path"; path: string }
  | { kind: "image"; data: string; mimeType: string; name?: string | null };

export async function sendPrompt(
  tab: string,
  workspace: string,
  message: string,
  attachments: AttachmentInput[] = [],
): Promise<string> {
  return invoke<string>("send_prompt", { tab, workspace, message, attachments });
}

export async function steerRun(
  tab: string,
  workspace: string,
  message: string,
  attachments: AttachmentInput[] = [],
): Promise<string> {
  return invoke<string>("steer_run", { tab, workspace, message, attachments });
}

export async function followUp(
  tab: string,
  workspace: string,
  message: string,
  attachments: AttachmentInput[] = [],
): Promise<string> {
  return invoke<string>("follow_up", { tab, workspace, message, attachments });
}

export interface WorkspaceImageData {
  dataUrl: string;
  mimeType: string;
  bytes: number;
}

export async function readWorkspaceImage(
  workspace: string,
  path: string,
): Promise<WorkspaceImageData> {
  return invoke<WorkspaceImageData>("read_workspace_image", { workspace, path });
}

export interface WorkspaceFile {
  path: string;
  name: string;
  dir: string;
}

export async function listWorkspaceFiles(workspace: string): Promise<WorkspaceFile[]> {
  return invoke<WorkspaceFile[]>("list_workspace_files", { workspace });
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  size: number;
}

export interface WorkspaceText {
  path: string;
  content: string;
  bytes: number;
  modifiedMs: number;
}

export interface WorkspaceStat {
  bytes: number;
  modifiedMs: number;
}

export async function listWorkspaceDir(
  workspace: string,
  path: string,
  showIgnored = false,
): Promise<WorkspaceEntry[]> {
  return invoke<WorkspaceEntry[]>("list_workspace_dir", { workspace, path, showIgnored });
}

export async function readWorkspaceText(
  workspace: string,
  path: string,
): Promise<WorkspaceText> {
  return invoke<WorkspaceText>("read_workspace_text", { workspace, path });
}

export async function writeWorkspaceText(
  workspace: string,
  path: string,
  contents: string,
): Promise<WorkspaceText> {
  return invoke<WorkspaceText>("write_workspace_text", { workspace, path, contents });
}

export async function workspaceFileStat(
  workspace: string,
  path: string,
): Promise<WorkspaceStat> {
  return invoke<WorkspaceStat>("workspace_file_stat", { workspace, path });
}

/** Committed content at HEAD, or null when the file is untracked or binary. */
export async function workspaceHeadText(
  workspace: string,
  path: string,
): Promise<string | null> {
  return invoke<string | null>("workspace_head_text", { workspace, path });
}

export type ChangeScope = "unstaged" | "staged";

export interface ChangedFile {
  path: string;
  status: string;
  staged: boolean;
  additions: number;
  deletions: number;
}

export async function workspaceChanges(
  workspace: string,
  scope: ChangeScope,
): Promise<ChangedFile[]> {
  return invoke<ChangedFile[]>("workspace_changes", { workspace, scope });
}

export async function workspaceDiff(
  workspace: string,
  path: string,
  scope: ChangeScope,
): Promise<string> {
  return invoke<string>("workspace_diff", { workspace, path, scope });
}

export type TerminalEvent =
  | { type: "data"; data: string }
  | { type: "exit"; code: number | null }
  | { type: "error"; message: string };

export async function terminalOpen(
  tab: string,
  cwd: string,
  cols: number,
  rows: number,
  onEvent: Channel<TerminalEvent>,
): Promise<void> {
  await invoke("terminal_open", { tab, cwd, cols, rows, onEvent });
}

export async function terminalWrite(tab: string, data: string): Promise<void> {
  await invoke("terminal_write", { tab, data });
}

export async function terminalResize(tab: string, cols: number, rows: number): Promise<void> {
  await invoke("terminal_resize", { tab, cols, rows });
}

export async function terminalClose(tab: string): Promise<void> {
  await invoke("terminal_close", { tab });
}

/** Reports that output reached the terminal, releasing the reader's window. */
export async function terminalAck(tab: string, bytes: number): Promise<void> {
  await invoke("terminal_ack", { tab, bytes });
}

export async function requestMessages(tab: string): Promise<string> {
  return invoke<string>("request_messages", { tab });
}

export type PermissionMode = "ask" | "allow";
export type PermissionDecision = "allow_once" | "allow_always" | "deny";

export async function setPermissionMode(tab: string, mode: PermissionMode): Promise<string> {
  return invoke<string>("set_permission_mode", { tab, mode });
}

export async function setPlanMode(tab: string, enabled: boolean): Promise<string> {
  return invoke<string>("set_plan_mode", { tab, enabled });
}

export async function respondPermission(
  tab: string,
  requestId: string,
  decision: PermissionDecision,
): Promise<string> {
  return invoke<string>("respond_permission", { tab, requestId, decision });
}

export async function abortRun(tab: string): Promise<void> {
  await invoke("abort_run", { tab });
}

export async function refreshState(tab: string): Promise<void> {
  await invoke("refresh_state", { tab });
}

export async function requestThemes(tab: string): Promise<string> {
  return invoke<string>("request_themes", { tab });
}

export async function requestConfig(tab: string): Promise<string> {
  return invoke<string>("request_config", { tab });
}

export interface SubagentType {
  name: string;
  description: string | null;
  model: string | null;
  tools: "inherit" | string[];
  max_turns: number | null;
  timeout_secs: number | null;
}

export interface SubagentRun {
  call_id: string;
  agent: string;
  description: string;
  depth: number;
  session_id: string | null;
  turns: number;
  activity: string;
  state: "queued" | "running" | "completed" | "turn_limit" | "aborted" | "error";
  elapsed_ms: number;
  cost_usd: number;
  error: string | null;
  persisted: boolean;
}

export interface SubagentsStatus {
  active: boolean;
  enabled: boolean;
  mode: SubagentMode;
  force_once: boolean;
  max_parallel: number;
  max_depth: number;
  max_turns: number;
  timeout_secs: number;
  result_max_bytes: number;
  types: SubagentType[];
  runs: SubagentRun[];
}

export async function requestSubagents(tab: string): Promise<string> {
  return invoke<string>("request_subagents", { tab });
}

export async function setSubagents(
  tab: string,
  mode: SubagentMode | null,
  parallel: number | null = null,
): Promise<string> {
  return invoke<string>("set_subagents", { tab, mode, parallel });
}

export async function cancelSubagent(tab: string, callId: string): Promise<string> {
  return invoke<string>("cancel_subagent", { tab, callId });
}

export async function newSession(tab: string): Promise<string> {
  return invoke<string>("new_session", { tab });
}

export interface ProjectInfo {
  branch: string | null;
  root: string | null;
  dirty: boolean;
}

export async function projectInfo(workspace: string): Promise<ProjectInfo> {
  return invoke<ProjectInfo>("project_info", { workspace });
}

export interface BranchInfo {
  name: string;
  current: boolean;
}

/** Lists the workspace's local branches, most recently committed first. */
export async function listBranches(workspace: string): Promise<BranchInfo[]> {
  return invoke<BranchInfo[]>("list_branches", { workspace });
}

/** Switches the workspace repository to an existing local branch. */
export async function switchBranch(workspace: string, branch: string): Promise<ProjectInfo> {
  return invoke<ProjectInfo>("switch_branch", { workspace, branch });
}

/** Creates a local branch at HEAD and switches to it. */
export async function createBranch(workspace: string, branch: string): Promise<ProjectInfo> {
  return invoke<ProjectInfo>("create_branch", { workspace, branch });
}

export interface EffectiveConfig {
  provider: string;
  model: string;
  thinking: string;
  max_turns: number;
  allow: string[];
  base_url?: string | null;
  extensions_disabled: string[];
  session_dir: string;
  config_path: string;
  auth_path: string;
}

export async function stopSession(tab: string): Promise<void> {
  await invoke("stop_session", { tab });
}

export async function stopTab(tab: string): Promise<void> {
  await invoke("stop_tab", { tab });
}

export interface UsageTotals {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning?: number | null;
  total_tokens: number;
  cost: {
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    total: number;
    total_from_provider?: boolean;
  };
}

export interface SessionTreeRow {
  id: string;
  parent_id: string | null;
  depth: number;
  on_branch: boolean;
  kind: string;
  description: string;
}

export interface SessionEntriesResponse {
  session: string | null;
  parent_session: string | null;
  leaf: string | null;
  leaf_target: string | null;
  entries: unknown[];
  tree: SessionTreeRow[];
}

export interface SessionStatsResponse {
  session: string | null;
  messages: number;
  entries: number;
  estimated_tokens: number;
  context_window: number;
  context_percent: number;
  usage?: UsageTotals | null;
  totals: UsageTotals;
  by_kind: Record<string, UsageTotals>;
}

export async function requestEntries(tab: string): Promise<string> {
  return invoke<string>("request_entries", { tab });
}

export async function requestStats(tab: string): Promise<string> {
  return invoke<string>("request_stats", { tab });
}

export async function compactContext(
  tab: string,
  instructions: string | null = null,
): Promise<string> {
  return invoke<string>("compact_context", { tab, instructions });
}

export async function setLeaf(tab: string, entryId: string | null): Promise<string> {
  return invoke<string>("set_leaf", { tab, entryId });
}

export async function forkSession(tab: string, entryId: string | null): Promise<string> {
  return invoke<string>("fork_session", { tab, entryId });
}

export async function cloneSession(tab: string): Promise<string> {
  return invoke<string>("clone_session", { tab });
}

/** Per-tab view of the bridge commands.
 *
 * Every command is scoped to a tab so hidden panes cannot steer the sidecar of
 * the pane the user is looking at.
 */
export function createTabIpc(tab: string) {
  return {
    startSession: (
      workspace: string,
      resume: string | null,
      subagents: SubagentMode,
      subagentParallel: number | null,
      handlers: SessionHandlers,
      provider: string | null = null,
      model: string | null = null,
    ) =>
      startSession(
        tab,
        workspace,
        resume,
        subagents,
        subagentParallel,
        handlers,
        provider,
        model,
      ),
    sendPrompt: (workspace: string, message: string, attachments: AttachmentInput[] = []) =>
      sendPrompt(tab, workspace, message, attachments),
    steerRun: (workspace: string, message: string, attachments: AttachmentInput[] = []) =>
      steerRun(tab, workspace, message, attachments),
    followUp: (workspace: string, message: string, attachments: AttachmentInput[] = []) =>
      followUp(tab, workspace, message, attachments),
    requestMessages: () => requestMessages(tab),
    requestEntries: () => requestEntries(tab),
    requestStats: () => requestStats(tab),
    compactContext: (instructions: string | null = null) => compactContext(tab, instructions),
    setLeaf: (entryId: string | null) => setLeaf(tab, entryId),
    forkSession: (entryId: string | null) => forkSession(tab, entryId),
    cloneSession: () => cloneSession(tab),
    setPermissionMode: (mode: PermissionMode) => setPermissionMode(tab, mode),
    setPlanMode: (enabled: boolean) => setPlanMode(tab, enabled),
    respondPermission: (requestId: string, decision: PermissionDecision) =>
      respondPermission(tab, requestId, decision),
    abortRun: () => abortRun(tab),
    refreshState: () => refreshState(tab),
    requestThemes: () => requestThemes(tab),
    requestConfig: () => requestConfig(tab),
    requestCatalog: () => requestCatalog(tab),
    requestSubagents: () => requestSubagents(tab),
    setSubagents: (mode: SubagentMode | null, parallel: number | null = null) =>
      setSubagents(tab, mode, parallel),
    cancelSubagent: (callId: string) => cancelSubagent(tab, callId),
    newSession: () => newSession(tab),
    requestAuthStatus: () => requestAuthStatus(tab),
    setAuthKey: (provider: string, key: string, verify: boolean) =>
      setAuthKey(tab, provider, key, verify),
    logoutProvider: (provider: string) => logoutProvider(tab, provider),
    setConfigValue: (key: string, value: string) => setConfigValue(tab, key, value),
    setModel: (model: string, provider: string | null = null) => setModel(tab, model, provider),
    runtimeInfo: () => runtimeInfo(tab),
    stopSession: () => stopSession(tab),
    stopTab: () => stopTab(tab),
  };
}

export type TabIpc = ReturnType<typeof createTabIpc>;

export async function revealPath(workspace: string, path: string): Promise<void> {
  await invoke("reveal_path", { workspace, path });
}

export interface EditorStatus {
  vscode: boolean;
  vscodePath: string | null;
}

export async function editorStatus(): Promise<EditorStatus> {
  return invoke<EditorStatus>("editor_status");
}

export async function openInEditor(
  workspace: string,
  path: string,
  line?: number,
): Promise<void> {
  await invoke("open_in_editor", { workspace, path, line });
}

export async function openPath(workspace: string, path: string): Promise<void> {
  await invoke("open_path", { workspace, path });
}

export async function openExternal(url: string): Promise<void> {
  await invoke("open_external", { url });
}

/**
 * Asks the user where to save a report and writes it there.
 *
 * The destination comes from the native dialog opened in Rust, so the webview
 * never supplies a path. Returns `null` when the user cancels.
 */
export async function saveTextReport(options: {
  title: string;
  fileName: string;
  contents: string;
}): Promise<string | null> {
  return invoke<string | null>("save_text_report", {
    title: options.title,
    fileName: options.fileName,
    contents: options.contents,
  });
}

/**
 * Opens the native print dialog for the calling window.
 *
 * The chat is rendered into a print-only document first, so the dialog sees the
 * transcript rather than the app chrome.
 */
export async function printWindow(): Promise<void> {
  await invoke("print_window");
}

/**
 * Opens the native file picker and returns the chosen paths.
 *
 * Rust records each choice, which is what allows a file outside the workspace to
 * be attached. Returns an empty list when the user cancels.
 */
export async function pickAttachments(): Promise<string[]> {
  return invoke<string[]>("pick_attachments");
}

export interface VoiceStatus {
  available: boolean;
  configured: boolean;
  model: string;
  maxSeconds: number;
  input: string | null;
}

/** Reports whether voice prompts can run and which microphone will be used. */
export async function voiceStatus(): Promise<VoiceStatus> {
  return invoke<VoiceStatus>("voice_status");
}

/** Starts native microphone capture. */
export async function voiceStart(language: string | null = null): Promise<void> {
  await invoke("voice_start", { language });
}

export interface VoiceTranscript {
  text: string;
  elapsedMs: number;
  costUsd: number | null;
}

/** Stops recording, transcribes it, and returns the text. */
export async function voiceStop(): Promise<VoiceTranscript> {
  return invoke<VoiceTranscript>("voice_stop");
}

/** Stops recording and discards the audio. */
export async function voiceCancel(): Promise<void> {
  await invoke("voice_cancel");
}

/** Current input level (0..1) for the recording indicator. */
export async function voiceLevel(): Promise<number> {
  return invoke<number>("voice_level");
}

/** Event the recorder pushes ~40×/s while recording with the current level. */
export const VOICE_LEVEL_EVENT = "voice://level";

/** Reads text aloud with the system speech synthesiser. */
export async function speakText(text: string): Promise<void> {
  await invoke("speak_text", { text });
}

/** Stops any message currently being read. */
export async function stopSpeaking(): Promise<void> {
  await invoke("stop_speaking");
}

/** Whether the speech synthesiser is still talking. */
export async function speechActive(): Promise<boolean> {
  return invoke<boolean>("speech_active");
}

/** Opens macOS's Microphone privacy pane. */
export async function openMicrophoneSettings(): Promise<void> {
  await invoke("open_microphone_settings");
}

/** Closes the window after the user confirmed nothing is lost. */
export async function closeWindow(): Promise<void> {
  await invoke("close_window");
}

export interface SettingsNotice {
  tone: "ok" | "error";
  text: string;
}

export interface SessionSummary {
  id: string;
  name: string | null;
  cwd: string;
  path: string;
  createdAt: string;
  /** Last activity time in milliseconds since the epoch; 0 when unavailable. */
  updatedAt: number;
  messages: number;
  parentSession: string | null;
  firstUser: string | null;
  lastUser: string | null;
}

export async function listSessions(workspaces: string[]): Promise<SessionSummary[]> {
  return invoke<SessionSummary[]>("list_sessions", { workspaces });
}

export async function renameSession(path: string, name: string): Promise<void> {
  await invoke("rename_session", { path, name });
}

/**
 * Asks the user where to export a session and writes the HTML there.
 *
 * Returns `null` when the user cancels.
 */
export async function exportSession(path: string, fileName: string): Promise<string | null> {
  return invoke<string | null>("export_session", { path, fileName });
}

export async function deleteSession(path: string): Promise<void> {
  await invoke("delete_session", { path });
}

export interface CatalogModel {
  id: string;
  name: string;
  provider: string;
  api: string;
  context_window: number;
  max_output_tokens: number;
  reasoning: boolean;
  cost: {
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
  };
}

export interface CatalogProvider {
  id: string;
  name: string;
  requires_key: boolean;
  env_var: string;
  default_model: string;
}

export interface Catalog {
  current: { api: string; provider: string; model: string };
  context_window: number;
  models: CatalogModel[];
  providers: CatalogProvider[];
}

export interface AuthProvider {
  provider: string;
  name: string;
  configured: boolean;
  usable: boolean;
  source: string | null;
  env_var: string | null;
  error: string | null;
}

export interface AuthStatus {
  providers: AuthProvider[];
  auth_path: string;
}

export interface BinaryStatus {
  found: boolean;
  path: string | null;
  source: string | null;
  version: string | null;
  configPath: string;
  configExists: boolean;
  authPath: string;
  authExists: boolean;
}

export interface RuntimeInfo {
  version: string;
  target: string;
  pid: number | null;
}

export async function runtimeInfo(tab: string): Promise<RuntimeInfo> {
  return invoke<RuntimeInfo>("runtime_info", { tab });
}

export interface WorkspaceSuggestion {
  icon: string;
  title: string;
  description: string;
  prompt: string;
}

export async function workspaceSuggestions(
  workspace: string,
  dirty: boolean,
): Promise<WorkspaceSuggestion[]> {
  return invoke<WorkspaceSuggestion[]>("workspace_suggestions", { workspace, dirty });
}

export interface ExtensionInfo {
  name: string;
  version: string;
  description: string;
  path: string;
  source: string;
}

export async function requestCatalog(tab: string): Promise<string> {
  return invoke<string>("request_catalog", { tab });
}

export async function requestAuthStatus(tab: string): Promise<string> {
  return invoke<string>("request_auth_status", { tab });
}

export async function setAuthKey(
  tab: string,
  provider: string,
  key: string,
  verify: boolean,
): Promise<string> {
  return invoke<string>("set_auth_key", { tab, provider, key, verify });
}

export async function logoutProvider(tab: string, provider: string): Promise<string> {
  return invoke<string>("logout_provider", { tab, provider });
}

export async function setConfigValue(tab: string, key: string, value: string): Promise<string> {
  return invoke<string>("set_config_value", { tab, key, value });
}

/**
 * Switches the model of the running session.
 *
 * The sidecar applies it immediately, so no restart is needed. The provider is
 * optional and must match the running one; the CLI refuses a provider change.
 * Persisting the choice to `config.toml` is a separate `setConfigValue` call.
 */
export async function setModel(
  tab: string,
  model: string,
  provider: string | null = null,
): Promise<string> {
  return invoke<string>("set_model", { tab, model, provider });
}

export async function binaryStatus(): Promise<BinaryStatus> {
  return invoke<BinaryStatus>("binary_status");
}

export async function listExtensions(workspace: string): Promise<ExtensionInfo[]> {
  return invoke<ExtensionInfo[]>("list_extensions", { workspace });
}

export async function listModels(): Promise<CatalogModel[]> {
  return invoke<CatalogModel[]>("list_models");
}

export async function openConfigFile(): Promise<void> {
  await invoke("open_config_file");
}

export interface StoredConfig {
  exists: boolean;
  provider: string | null;
  model: string | null;
  baseUrl: string | null;
  extensionsDisabled: string[] | null;
}

export async function readStoredConfig(): Promise<StoredConfig> {
  return invoke<StoredConfig>("read_stored_config");
}
