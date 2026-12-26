import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { CommandPalette, type Command } from "../../components/CommandPalette";
import { Composer } from "../../components/Composer";
import { DetailsPanel } from "../../components/DetailsPanel";
import { ChangesPane } from "../../components/panes/ChangesPane";
import { EditorTabs, type FilesOpenRequest } from "../../components/panes/EditorTabs";
import { FilesPane } from "../../components/panes/FilesPane";
import { PaneFrame } from "../../components/panes/PaneFrame";
import { WorkspaceLayout } from "../../components/panes/WorkspaceLayout";
import { OnboardingDialog } from "../../components/OnboardingDialog";
import {
  SettingsDialog,
  type SettingsPaneId,
  type SettingsPaneRequest,
} from "../../components/SettingsDialog";
import { Sidebar } from "../../components/Sidebar";
import { TopBar } from "../../components/TopBar";
import { Welcome } from "../../components/Welcome";
import type { ChatActions } from "../chat/MessageView";
import { Transcript } from "../chat/TranscriptView";
import type { WorkingPhase } from "../chat/WorkingIndicator";
import { ExportDocument } from "../chat/ExportDocument";
import {
  exportFileName,
  hasExportableMessages,
  transcriptToMarkdown,
} from "../chat/export";
import { searchTranscript, type SearchMatch } from "../../lib/transcriptSearch";
import { emptyTranscript, transcriptReducer } from "../chat/transcript";
import { PermissionQueue } from "../permissions/PermissionQueue";
import { CompactionDialog, SessionTreeDialog, UsageDialog } from "./SessionDialogs";
import {
  activePermission,
  dequeuePermission,
  enqueuePermission,
} from "../permissions/queue";
import {
  binaryStatus,
  createBranch as createGitBranch,
  createTabIpc,
  deleteSession,
  exportSession,
  fetchWorkspaceDefaults,
  listExtensions,
  listModels,
  listSessions,
  openConfigFile,
  openExternal,
  printWindow,
  projectInfo,
  renameSession,
  revealPath,
  readStoredConfig,
  saveTextReport,
  switchBranch as switchGitBranch,
  type AttachmentInput,
  type AuthStatus,
  type BinaryStatus,
  type Catalog,
  type CatalogModel,
  type EffectiveConfig,
  type ExtensionInfo,
  type PermissionDecision,
  type ProjectInfo,
  type RuntimeInfo,
  type SessionHandlers,
  type SessionInfo,
  type SessionEntriesResponse,
  type SessionStatsResponse,
  type SessionSummary,
  type SettingsNotice,
  type StoredConfig,
  type SubagentMode,
  type SubagentsStatus,
} from "../../lib/ipc";
import {
  isAgentEvent,
  pathArgument,
  textOf,
  thinkingOf,
  type Message,
  type RpcPermissionRequest,
  type RpcResponse,
  type ServerRecord,
  type SessionState,
} from "../../lib/protocol";
import {
  BUILTIN_THEME_PALETTES,
  THEME_STORAGE_KEY,
  applyTheme,
  mergeThemePalettes,
  resolveThemeName,
  storedThemeName,
  type ThemePalette,
} from "../../lib/theme";
import { planModelChange, selectionMatchesRunning } from "../../lib/modelSwitch";
import {
  clearModelOverride,
  loadModelOverride,
  saveModelOverride,
  type ModelOverride,
  type ModelScope,
} from "../../lib/modelOverrides";
import { isMissingSessionError, resumeIdFor } from "../../lib/session";
import { usePaneLayout } from "../../lib/layout";
import { openNewWindow } from "../../lib/windows";
import { loadRecentWorkspaces, rememberWorkspace } from "../../lib/workspaces";

interface Banner {
  tone: "error" | "warn" | "info";
  text: string;
}

/** One in-flight RPC request waiting for its matching response record. */
interface ResponseWaiter {
  match: (record: RpcResponse) => boolean;
  resolve: (record: RpcResponse) => void;
  reject: (error: Error) => void;
  timer: number;
}

/** One provider/model selection from Settings. */
interface ModelSelection {
  provider: string;
  model: string;
  scope: ModelScope;
}

const ONBOARDING_KEY = "codie.onboarded.v1";
const SUBAGENTS_STORAGE_KEY = "codie.subagents.enabled";
const SUBAGENT_PARALLEL_STORAGE_KEY = "codie.subagents.parallel";
const IDLE_MINUTES_KEY = "codie.idle.minutes";
/** Automatic connect attempts before the app stops and asks the user. */
const MAX_AUTO_CONNECT_ATTEMPTS = 5;
/** How long the print-only document stays mounted as a fallback for `afterprint`. */
const PRINT_DOCUMENT_TIMEOUT_MS = 120_000;

const MUTATING_FILE_TOOLS = new Set(["write", "edit"]);

const TerminalPane = lazy(() =>
  import("../../components/panes/TerminalPane").then((module) => ({
    default: module.TerminalPane,
  })),
);

export interface PaneSnapshot {
  workspace: string;
  sessionId: string | null;
  persisted: boolean;
  running: boolean;
  pending: number;
  /** Editor buffers with unsaved changes, for the window close guard. */
  dirty: number;
}

interface SessionPaneProps {
  tabId: string;
  windowLabel: string;
  active: boolean;
  initialWorkspace: string;
  initialResume: string | null;
  onSnapshot: (tabId: string, snapshot: PaneSnapshot) => void;
}

export function SessionPane({
  tabId,
  windowLabel,
  active,
  initialWorkspace,
  initialResume,
  onSnapshot,
}: SessionPaneProps) {
  const ipc = useMemo(() => createTabIpc(tabId), [tabId]);
  const activeRef = useRef(active);
  activeRef.current = active;
  const initialResumeRef = useRef<string | null>(initialResume);
  const [workspace, setWorkspace] = useState(
    () =>
      initialWorkspace.trim() ||
      new URLSearchParams(window.location.search).get("workspace")?.trim() ||
      "",
  );
  const [home, setHome] = useState("");
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [state, setState] = useState<SessionState | null>(null);
  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [config, setConfig] = useState<EffectiveConfig | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPaneRequest, setSettingsPaneRequest] = useState<SettingsPaneRequest | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [printing, setPrinting] = useState(false);
  const printClearTimer = useRef<number | null>(null);
  const [stderr, setStderr] = useState<string[]>([]);
  const [queued, setQueued] = useState<{ id: number; text: string }[]>([]);
  const [permissions, setPermissions] = useState<RpcPermissionRequest[]>([]);
  const [autoApprove, setAutoApprove] = useState(false);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionSearch, setSessionSearch] = useState("");
  const [recents, setRecents] = useState<string[]>(loadRecentWorkspaces);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [allModels, setAllModels] = useState<CatalogModel[]>([]);
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [binary, setBinary] = useState<BinaryStatus | null>(null);
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);
  const [storedConfig, setStoredConfig] = useState<StoredConfig | null>(null);
  const [extensions, setExtensions] = useState<ExtensionInfo[]>([]);
  const [settingsNotice, setSettingsNotice] = useState<SettingsNotice | null>(null);
  const [restartRequired, setRestartRequired] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [subagents, setSubagentStatus] = useState<SubagentsStatus | null>(null);
  const [subagentEnabled, setSubagentEnabled] = useState(
    () => localStorage.getItem(SUBAGENTS_STORAGE_KEY) !== "off",
  );
  const [subagentParallel, setSubagentParallel] = useState(() => {
    const stored = Number(localStorage.getItem(SUBAGENT_PARALLEL_STORAGE_KEY));
    return stored >= 1 && stored <= 8 ? stored : 4;
  });
  const [transcript, dispatchTranscript] = useReducer(transcriptReducer, emptyTranscript);
  const [entries, setEntries] = useState<SessionEntriesResponse | null>(null);
  const [stats, setStats] = useState<SessionStatsResponse | null>(null);
  const [treeOpen, setTreeOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [compactOpen, setCompactOpen] = useState(false);
  const [compactBusy, setCompactBusy] = useState(false);
  const [collapseEpoch, setCollapseEpoch] = useState(0);
  const [idleMinutes, setIdleMinutes] = useState(() => {
    const stored = Number(localStorage.getItem(IDLE_MINUTES_KEY));
    return [0, 15, 30, 60].includes(stored) ? stored : 30;
  });
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchIndex, setSearchIndex] = useState(0);
  const [searchNonce, setSearchNonce] = useState(0);
  const queueId = useRef(0);

  const [themes, setThemes] = useState<ThemePalette[]>(() => [...BUILTIN_THEME_PALETTES]);
  const [themeName, setThemeName] = useState(storedThemeName);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [openFileRequest, setOpenFileRequest] = useState<FilesOpenRequest | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  const [gitEpoch, setGitEpoch] = useState(0);
  const [planMode, setPlanMode] = useState(false);
  // Sidecars older than the `plan_mode` capability reject `set_plan_mode`, so
  // disable the toggle until the CLI is rebuilt instead of surfacing a raw
  // protocol error. Unknown (no session yet) is treated as supported so the
  // control does not flash while connecting.
  const planModeSupported = session === null || (session.features ?? []).includes("plan_mode");
  const systemDark = useSystemDark();

  const {
    layout: paneLayout,
    setPane: setPaneVisible,
    togglePane,
    setSizes: setPaneSizes,
    setSidebarWidth,
    reset: resetPanes,
  } = usePaneLayout(windowLabel);
  const detailsOpen = paneLayout.panes.inspector;
  const setDetailsOpen = useCallback(
    (value: boolean | ((current: boolean) => boolean)) => setPaneVisible("inspector", value),
    [setPaneVisible],
  );

  const stopping = useRef(false);
  const sessionRef = useRef<SessionInfo | null>(null);
  const transcriptDepthRef = useRef(0);
  const workspaceRef = useRef("");
  const recentsRef = useRef(recents);
  const permissionsRef = useRef(permissions);
  const runningRef = useRef(false);
  const lastActivity = useRef(Date.now());
  const bootstrappedSessions = useRef(false);
  const configPathRef = useRef("");
  const restartTimer = useRef<number | null>(null);
  const restartAction = useRef<() => void>(() => {});
  /** Per-workspace provider/model override for this tab, when it has one. */
  const [override, setOverride] = useState<ModelOverride | null>(null);
  const overrideRef = useRef<ModelOverride | null>(null);
  overrideRef.current = override;
  const autoConnectAttempts = useRef(0);
  const [dirtyFiles, setDirtyFiles] = useState(0);
  const toolArgs = useRef(new Map<string, unknown>());  const autoConnectPaused = useRef(false);
  const requestStart = useRef<number | null>(null);

  sessionRef.current = session;
  workspaceRef.current = workspace;
  recentsRef.current = recents;
  permissionsRef.current = permissions;
  runningRef.current = transcript.running;
  transcriptDepthRef.current = transcript.entries.length;
  configPathRef.current = config?.config_path ?? binary?.configPath ?? "";

  const refreshProject = useCallback(() => {
    const target = sessionRef.current?.cwd ?? workspaceRef.current;
    if (!target) {
      return;
    }
    void projectInfo(target)
      .then(setProject)
      .catch(() => setProject(null));
  }, []);

  useEffect(() => {
    const onGit = () => {
      setGitEpoch((value) => value + 1);
      refreshProject();
    };
    window.addEventListener("codie-git", onGit);
    return () => window.removeEventListener("codie-git", onGit);
  }, [refreshProject]);

  useEffect(() => {
    if (typeof state?.plan_mode === "boolean") {
      setPlanMode(state.plan_mode);
    }
  }, [state?.plan_mode]);

  useEffect(() => {
    applyTheme(themeName, themes, systemDark);
  }, [themeName, themes, systemDark]);

  useEffect(() => {
    localStorage.setItem(THEME_STORAGE_KEY, themeName);
    window.dispatchEvent(new CustomEvent("codie-theme", { detail: themeName }));
  }, [themeName]);

  useEffect(() => {
    const onTheme = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (detail) {
        setThemeName(detail);
      }
    };
    window.addEventListener("codie-theme", onTheme);
    return () => window.removeEventListener("codie-theme", onTheme);
  }, []);

  useEffect(() => {
    localStorage.setItem(SUBAGENTS_STORAGE_KEY, subagentEnabled ? "on" : "off");
  }, [subagentEnabled]);

  useEffect(() => {
    localStorage.setItem(SUBAGENT_PARALLEL_STORAGE_KEY, String(subagentParallel));
  }, [subagentParallel]);

  useEffect(() => {
    let cancelled = false;
    fetchWorkspaceDefaults()
      .then((defaults) => {
        if (!cancelled) {
          setHome(defaults.home);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void ipc.runtimeInfo()
      .then((info) => {
        if (!cancelled) {
          setRuntime(info);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const dropQueued = useCallback((text: string) => {
    setQueued((current) => {
      const index = current.findIndex((item) => item.text === text);
      if (index === -1) {
        return current;
      }
      return [...current.slice(0, index), ...current.slice(index + 1)];
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    void binaryStatus()
      .then((status) => {
        if (cancelled) {
          return;
        }
        setBinary(status);
        const done = localStorage.getItem(ONBOARDING_KEY) === "done";
        if (!status.found) {
          if (!done) {
            setOnboardingOpen(true);
          }
        } else if (!done && !status.configExists && !status.authExists) {
          setOnboardingOpen(true);
        } else if (!done) {
          localStorage.setItem(ONBOARDING_KEY, "done");
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshSessions = useCallback(async (preferred?: string) => {
    const roots = Array.from(
      new Set(
        [
          preferred ?? "",
          sessionRef.current?.cwd ?? "",
          workspaceRef.current,
          ...recentsRef.current,
        ].filter((value) => value.length > 0),
      ),
    );
    if (roots.length === 0) {
      return;
    }
    setSessionsLoading(true);
    try {
      setSessions(await listSessions(roots));
    } catch (error) {
      setBanner({ tone: "error", text: `Could not list sessions: ${String(error)}` });
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  const refreshLocalSettings = useCallback(async () => {
    try {
      const status = await binaryStatus();
      setBinary(status);
      try {
        setStoredConfig(await readStoredConfig());
      } catch {
        setStoredConfig(null);
      }
      const workspacePath = sessionRef.current?.cwd ?? workspaceRef.current;
      if (workspacePath) {
        try {
          setExtensions(await listExtensions(workspacePath));
        } catch {
          setExtensions([]);
        }
      }
      try {
        setAllModels(await listModels());
      } catch {
        setAllModels([]);
      }
    } catch {
      // Binary inspection is best-effort; the banner covers connect failures.
    }
  }, []);

  const loadSettingsData = useCallback(() => {
    void refreshLocalSettings();
    if (connected) {
      void ipc.requestConfig().catch(() => undefined);
      void ipc.requestCatalog().catch(() => undefined);
      void ipc.requestAuthStatus().catch(() => undefined);
      void ipc.requestSubagents().catch(() => undefined);
    }
  }, [connected, refreshLocalSettings]);

  const responseWaiters = useRef<ResponseWaiter[]>([]);
  /** Bumped for every sidecar connection so late events from an old one are ignored. */
  const connectionGeneration = useRef(0);
  /** Set while provider/model saves restart explicitly instead of on a timer. */
  const orchestratingSelection = useRef(false);

  const failResponseWaiters = useCallback((message: string) => {
    const waiters = responseWaiters.current.splice(0);
    for (const waiter of waiters) {
      window.clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
  }, []);

  const awaitResponse = useCallback(
    (
      label: string,
      match: (record: RpcResponse) => boolean,
      send: () => Promise<unknown>,
    ): Promise<RpcResponse> =>
      new Promise((resolve, reject) => {
        const waiter = {
          match,
          resolve,
          reject,
          timer: 0,
        } as ResponseWaiter;
        waiter.timer = window.setTimeout(() => {
          const index = responseWaiters.current.indexOf(waiter);
          if (index !== -1) {
            responseWaiters.current.splice(index, 1);
          }
          reject(new Error(`${label} timed out`));
        }, 10_000);
        responseWaiters.current.push(waiter);
        void send().catch((error: unknown) => {
          const index = responseWaiters.current.indexOf(waiter);
          if (index !== -1) {
            responseWaiters.current.splice(index, 1);
          }
          window.clearTimeout(waiter.timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        });
      }),
    [],
  );

  const cancelScheduledRestart = useCallback(() => {
    if (restartTimer.current !== null) {
      window.clearTimeout(restartTimer.current);
      restartTimer.current = null;
    }
  }, []);

  const scheduleRestart = useCallback(() => {
    cancelScheduledRestart();
    restartTimer.current = window.setTimeout(() => {
      restartTimer.current = null;
      restartAction.current();
    }, 700);
  }, [cancelScheduledRestart]);

  useEffect(() => () => cancelScheduledRestart(), [cancelScheduledRestart]);

  const handlers: SessionHandlers = useMemo(
    () => ({
      onRecord: (record: ServerRecord) => {
        lastActivity.current = Date.now();
        if (record.type === "permission_request") {
          setPermissions((current) => enqueuePermission(current, record));
          return;
        }
        if (record.type === "response") {
          const waiterIndex = responseWaiters.current.findIndex((waiter) =>
            waiter.match(record),
          );
          if (waiterIndex !== -1) {
            const [waiter] = responseWaiters.current.splice(waiterIndex, 1);
            window.clearTimeout(waiter.timer);
            waiter.resolve(record);
          }
          if (!record.success) {
            const code = record.error?.code ?? "error";
            if (record.command === "abort" && code === "no_active_run") {
              return;
            }
            setBanner({
              tone: "error",
              text: `${record.command} failed: ${record.error?.message ?? code}`,
            });
            if (
              record.command === "set_config" ||
              record.command === "set_model" ||
              record.command === "auth_set_key" ||
              record.command === "auth_logout"
            ) {
              setSettingsNotice({
                tone: "error",
                text: record.error?.message ?? code,
              });
            }
            if (record.command === "prompt" || record.command === "steer") {
              dispatchTranscript({ type: "settled" });
            }
            if (record.command === "compact") {
              setCompactBusy(false);
            }
            return;
          }
          if (record.command === "get_catalog") {
            setCatalog(record.data as unknown as Catalog);
            return;
          }
          if (record.command === "get_subagents") {
            setSubagentStatus(record.data as unknown as SubagentsStatus);
            return;
          }
          if (record.command === "set_subagents") {
            setSubagentStatus(record.data as unknown as SubagentsStatus);
            return;
          }
          if (record.command === "cancel_subagent") {
            void ipc.requestSubagents().catch(() => undefined);
            return;
          }
          if (record.command === "auth_status") {
            setAuth(record.data as unknown as AuthStatus);
            return;
          }
          if (record.command === "set_model") {
            // The sidecar already switched; refresh everything derived from the
            // model so the chip, context meter, and cost basis stay correct.
            // Persistence is handled by the caller that awaited this response.
            void ipc.refreshState().catch(() => undefined);
            void ipc.requestCatalog().catch(() => undefined);
            void ipc.requestStats().catch(() => undefined);
            return;
          }
          if (record.command === "set_config") {
            const data = record.data as unknown as
              | { key?: string; value?: string; restart_required?: boolean }
              | undefined;
            // A model write only persists a switch already applied by
            // `set_model`; restarting for it would throw the session away.
            if (data?.key === "model") {
              setSettingsNotice({
                tone: "ok",
                text: typeof data.value === "string" ? `Model set to ${data.value}.` : "Model saved.",
              });
              void ipc.requestConfig().catch(() => undefined);
              void ipc.refreshState().catch(() => undefined);
              void refreshLocalSettings();
              return;
            }
            const restartWillBeHandled =
              orchestratingSelection.current &&
              (data?.key === "provider" || data?.key === "model");
            setSettingsNotice({
              tone: "ok",
              text:
                data?.restart_required && !restartWillBeHandled
                  ? `Saved ${data?.key ?? "configuration"}. Restarting to apply…`
                  : `Saved ${data?.key ?? "configuration"}.`,
            });
            if (data?.restart_required && !restartWillBeHandled) {
              setRestartRequired(true);
              scheduleRestart();
            }
            void ipc.requestConfig().catch(() => undefined);
            void ipc.refreshState().catch(() => undefined);
            void refreshLocalSettings();
            return;
          }
          if (record.command === "auth_set_key" || record.command === "auth_logout") {
            const data = record.data as unknown as
              | { provider?: string; restart_required?: boolean }
              | undefined;
            setSettingsNotice({
              tone: "ok",
              text:
                record.command === "auth_set_key"
                  ? `Key saved${data?.provider ? ` for ${data.provider}` : ""}.`
                  : `Logged out${data?.provider ? ` of ${data.provider}` : ""}.`,
            });
            if (data?.restart_required) {
              setRestartRequired(true);
              scheduleRestart();
            }
            void ipc.requestAuthStatus().catch(() => undefined);
            void ipc.requestCatalog().catch(() => undefined);
            return;
          }
          if (record.command === "get_state") {
            const next = record.data as unknown as SessionState;
            setState(next);
            if (typeof next.persisted === "boolean") {
              setSession((current) =>
                current ? { ...current, persisted: next.persisted ?? current.persisted } : current,
              );
            }
            return;
          }
          if (record.command === "get_messages") {
            const data = record.data as unknown as { messages?: Message[] } | undefined;
            if (data?.messages) {
              dispatchTranscript({ type: "history", messages: data.messages });
            }
            return;
          }
          if (record.command === "get_config") {
            setConfig(record.data as unknown as EffectiveConfig);
            return;
          }
          if (record.command === "new_session") {
            const data = record.data as unknown as { session?: string } | undefined;
            dispatchTranscript({ type: "reset" });
            setBanner(null);
            setLastLatencyMs(null);
            requestStart.current = null;
            if (data?.session) {
              setSession((current) =>
                current ? { ...current, sessionId: data.session ?? current.sessionId } : current,
              );
            }
            setQueued([]);
            setPermissions([]);
            setPlanMode(false);
            void ipc.refreshState().catch(() => undefined);
            void ipc.requestMessages().catch(() => undefined);
            void refreshSessions();
            refreshProject();
            return;
          }
          if (record.command === "get_entries") {
            setEntries(record.data as unknown as SessionEntriesResponse);
            return;
          }
          if (record.command === "get_session_stats") {
            setStats(record.data as unknown as SessionStatsResponse);
            return;
          }
          if (
            record.command === "set_leaf" ||
            record.command === "fork_session" ||
            record.command === "clone_session"
          ) {
            const data = record.data as unknown as { session?: string } | undefined;
            dispatchTranscript({ type: "reset" });
            setQueued([]);
            setPermissions([]);
            setTreeOpen(false);
            if (data?.session) {
              setSession((current) =>
                current ? { ...current, sessionId: data.session ?? current.sessionId } : current,
              );
            }
            setBanner({
              tone: "info",
              text:
                record.command === "set_leaf"
                  ? "Switched the session branch."
                  : record.command === "fork_session"
                    ? "Forked the branch into a new session."
                    : "Cloned the session into a new file.",
            });
            void ipc.refreshState().catch(() => undefined);
            void ipc.requestMessages().catch(() => undefined);
            void ipc.requestEntries().catch(() => undefined);
            void ipc.requestStats().catch(() => undefined);
            void refreshSessions();
            refreshProject();
            return;
          }
          if (record.command === "compact") {
            setCompactBusy(false);
            setCompactOpen(false);
            setBanner({ tone: "info", text: "Compacted the context." });
            void ipc.refreshState().catch(() => undefined);
            void ipc.requestMessages().catch(() => undefined);
            void ipc.requestEntries().catch(() => undefined);
            void ipc.requestStats().catch(() => undefined);
            return;
          }
          if (record.command === "get_themes") {
            const data = record.data as unknown as { themes?: ThemePalette[] } | undefined;
            if (data?.themes?.length) {
              setThemes((current) => mergeThemePalettes(current, data.themes ?? []));
            }
            return;
          }
          if (record.command === "prompt") {
            const data = record.data as unknown as { warnings?: string[] } | undefined;
            if (data?.warnings?.length) {
              setBanner({ tone: "warn", text: data.warnings.join(" · ") });
            }
          }
          return;
        }

        if (record.type === "session") {
          setSession((current) =>
            current
              ? { ...current, sessionId: record.id, cwd: record.cwd, persisted: record.persisted }
              : {
                  sessionId: record.id,
                  cwd: record.cwd,
                  protocol: record.version,
                  resumed: false,
                  persisted: record.persisted,
                },
          );
          return;
        }

        if (record.type === "agent_settled") {
          if (requestStart.current !== null) {
            setLastLatencyMs(Math.max(1, Math.round(performance.now() - requestStart.current)));
            requestStart.current = null;
          }
          dispatchTranscript({ type: "settled" });
          setQueued([]);
          setPermissions([]);
          void ipc.refreshState().catch(() => undefined);
          void ipc.requestSubagents().catch(() => undefined);
          void ipc.requestEntries().catch(() => undefined);
          void ipc.requestStats().catch(() => undefined);
          void refreshSessions();
          refreshProject();
          setGitEpoch((value) => value + 1);
          window.dispatchEvent(
            new CustomEvent("codie-files-changed", {
              detail: { workspace: sessionRef.current?.cwd ?? workspaceRef.current },
            }),
          );
          return;
        }

        if (isAgentEvent(record)) {
          if (record.type === "tool_execution_start" || record.type === "tool_execution_update") {
            toolArgs.current.set(record.tool_call_id, record.args);
            if (toolArgs.current.size > 200) {
              const oldest = toolArgs.current.keys().next().value;
              if (oldest) {
                toolArgs.current.delete(oldest);
              }
            }
          }
          if (record.type === "tool_execution_end") {
            const args = toolArgs.current.get(record.tool_call_id);
            toolArgs.current.delete(record.tool_call_id);
            if (!record.is_error && args && MUTATING_FILE_TOOLS.has(record.tool_name)) {
              const path = pathArgument(args);
              if (path) {
                window.dispatchEvent(
                  new CustomEvent("codie-file-changed", {
                    detail: {
                      workspace: sessionRef.current?.cwd ?? workspaceRef.current,
                      path,
                    },
                  }),
                );
                setGitEpoch((value) => value + 1);
              }
            }
          }
          if (
            requestStart.current !== null &&
            (record.type === "message_start" || record.type === "message_update") &&
            record.message.role === "assistant"
          ) {
            setLastLatencyMs(Math.max(1, Math.round(performance.now() - requestStart.current)));
            requestStart.current = null;
          }
          dispatchTranscript({ type: "agent_event", event: record });
          if (record.type === "message_start" || record.type === "message_end") {
            if (record.message.role === "user") {
              dropQueued(textOf(record.message.content));
            }
          }
          if (record.type === "agent_end") {
            setPermissions([]);
            if (record.status === "turn_limit") {
              setBanner({
                tone: "warn",
                text: "The turn limit was reached. Send another prompt to continue.",
              });
            } else if (record.status === "error") {
              setBanner({
                tone: "error",
                text: "The run ended with an error. The session is still open; retry or send another prompt.",
              });
            }
            void ipc.refreshState().catch(() => undefined);
            refreshProject();
            setGitEpoch((value) => value + 1);
          }
        }
      },
      onStderr: (line: string) => {
        setStderr((current) => {
          const next = [...current, line];
          return next.length > 80 ? next.slice(next.length - 80) : next;
        });
      },
      onClosed: () => {
        if (stopping.current) {
          return;
        }
        failResponseWaiters("The codie process exited.");
        setConnected(false);
        setProject(null);
        setQueued([]);
        setPermissions([]);
        setAutoApprove(false);
    setPlanMode(false);
        setCatalog(null);
        setAuth(null);
        setSubagentStatus(null);
        setRestartRequired(false);
        dispatchTranscript({ type: "settled" });
        setBanner({
          tone: "error",
          text: "The codie process exited. Reconnecting; the session was saved.",
        });
      },
      onError: (message: string) => {
        setBanner({ tone: "error", text: message });
      },
    }),
    [
      dropQueued,
      failResponseWaiters,
      refreshLocalSettings,
      refreshProject,
      refreshSessions,
      scheduleRestart,
    ],
  );

  const connectTo = useCallback(
    async (
      target: string,
      resume: string | null = null,
      nextOverride?: ModelOverride | null,
    ) => {
      const trimmed = target.trim();
      if (!trimmed) {
        return;
      }
      // An explicit override wins; otherwise the workspace's stored one applies,
      // so reopening a workspace keeps the provider and model it was left on.
      const activeOverride =
        nextOverride !== undefined ? nextOverride : loadModelOverride(trimmed);
      cancelScheduledRestart();
      const generation = connectionGeneration.current + 1;
      connectionGeneration.current = generation;
      const connectionHandlers: SessionHandlers = {
        onRecord: (record) => {
          if (connectionGeneration.current === generation) {
            handlers.onRecord(record);
          }
        },
        onStderr: (line) => {
          if (connectionGeneration.current === generation) {
            handlers.onStderr(line);
          }
        },
        onClosed: () => {
          if (connectionGeneration.current === generation) {
            handlers.onClosed();
          }
        },
        onError: (message) => {
          if (connectionGeneration.current === generation) {
            handlers.onError(message);
          }
        },
      };
      autoConnectPaused.current = false;
      setConnecting(true);
      setBanner(null);
      setStderr([]);
      setState(null);
      setProject(null);
      setQueued([]);
      setPermissions([]);
      setAutoApprove(false);
    setPlanMode(false);
      setSubagentStatus(null);
      setRestartRequired(false);
      setSettingsNotice(null);
      setLastLatencyMs(null);
      requestStart.current = null;
      dispatchTranscript({ type: "reset" });
      stopping.current = false;
      try {
        let info: SessionInfo;
        const subagentMode: SubagentMode = subagentEnabled ? "auto" : "off";
        const subagentLimit = subagentEnabled ? subagentParallel : null;
        const overrideProvider = activeOverride?.provider ?? null;
        const overrideModel = activeOverride?.model ?? null;
        try {
          info = await ipc.startSession(
            trimmed,
            resume,
            subagentMode,
            subagentLimit,
            connectionHandlers,
            overrideProvider,
            overrideModel,
          );
        } catch (error) {
          if (resume && isMissingSessionError(error)) {
            // The saved session disappeared (deleted, moved, or never written).
            // Recover with a fresh session instead of leaving the sidecar dead.
            info = await ipc.startSession(
              trimmed,
              null,
              subagentMode,
              subagentLimit,
              connectionHandlers,
              overrideProvider,
              overrideModel,
            );
            setBanner({
              tone: "info",
              text: "The previous session is no longer available; started a new session.",
            });
          } else {
            throw error;
          }
        }
        setSession(info);
        setWorkspace(trimmed);
        workspaceRef.current = trimmed;
        setOverride(activeOverride);
        setRecents(rememberWorkspace(trimmed, recentsRef.current));
        try {
          await ipc.setPermissionMode("ask");
        } catch (error) {
          setBanner({
            tone: "warn",
            text: `Mutating tools may stay denied: could not enable approval prompts (${String(error)}).`,
          });
        }
        initialResumeRef.current = null;
        // A successful connect clears the retry budget so a later failure gets a
        // fresh set of attempts instead of inheriting an exhausted one.
        autoConnectAttempts.current = 0;
        setConnected(true);
        setFocusSignal((value) => value + 1);
        lastActivity.current = Date.now();
        await ipc.refreshState();
        void ipc.requestMessages().catch(() => undefined);
        void ipc.requestEntries().catch(() => undefined);
        void ipc.requestStats().catch(() => undefined);
        void ipc.requestThemes().catch(() => undefined);
        void ipc.requestConfig().catch(() => undefined);
        void ipc.requestCatalog().catch(() => undefined);
        void ipc.requestAuthStatus().catch(() => undefined);
        void ipc.requestSubagents().catch(() => undefined);
        void ipc.runtimeInfo().then(setRuntime).catch(() => undefined);
        refreshProject();
        void refreshSessions(trimmed);
        void refreshLocalSettings();
      } catch (error) {
        setConnected(false);
        setSession(null);
        setBanner({ tone: "error", text: `Could not start codie: ${String(error)}` });
        setSettingsNotice({ tone: "error", text: `Could not start codie: ${String(error)}` });
      } finally {
        setConnecting(false);
      }
    },
    [
      cancelScheduledRestart,
      handlers,
      refreshLocalSettings,
      refreshProject,
      refreshSessions,
      subagentEnabled,
      subagentParallel,
    ],
  );

  const connect = useCallback(() => connectTo(workspace), [connectTo, workspace]);

  // The app connects on its own: there is no connect button, so the workspace
  // opens in the background and only the status light reports progress.
  useEffect(() => {
    if (autoConnectPaused.current || onboardingOpen || connected || connecting) {
      return;
    }
    if (!binary || !binary.found) {
      return;
    }
    const target = workspace.trim();
    if (!target) {
      return;
    }
    const attempt = autoConnectAttempts.current;
    if (attempt >= MAX_AUTO_CONNECT_ATTEMPTS) {
      // Retrying forever hides a real problem (missing CLI, unreadable
      // workspace), so the give-up is visible and the user reconnects by hand.
      setBanner({
        tone: "error",
        text: `Could not open ${target} after ${MAX_AUTO_CONNECT_ATTEMPTS} attempts. Check that the codie CLI is installed, then reconnect.`,
      });
      return;
    }
    const timer = window.setTimeout(
      () => {
        autoConnectAttempts.current += 1;
        void connectTo(
          target,
          resumeIdFor(sessionRef.current, transcriptDepthRef.current) ?? initialResumeRef.current,
        );
      },
      // Exponential backoff: a sidecar that keeps failing should not be
      // restarted every 1.5 seconds.
      Math.min(1500 * 2 ** attempt, 15_000),
    );
    return () => window.clearTimeout(timer);
  }, [binary, connectTo, connected, connecting, onboardingOpen, workspace]);

  const disconnect = useCallback(async () => {
    autoConnectPaused.current = true;
    stopping.current = true;
    connectionGeneration.current += 1;
    failResponseWaiters("Session disconnected.");
    try {
      await ipc.stopSession();
    } catch (error) {
      setBanner({ tone: "error", text: String(error) });
    }
    setConnected(false);
    setSession(null);
    setState(null);
    setProject(null);
    setConfig(null);
    setQueued([]);
    setPermissions([]);
    setAutoApprove(false);
    setPlanMode(false);
    setCatalog(null);
    setAuth(null);
    setSubagentStatus(null);
    setRestartRequired(false);
    setSettingsNotice(null);
    dispatchTranscript({ type: "reset" });
  }, [failResponseWaiters]);

  const send = useCallback(
    async (text: string, attachments: AttachmentInput[] = []): Promise<boolean> => {
      setBanner(null);
      lastActivity.current = Date.now();
      requestStart.current = performance.now();
      try {
        const target = sessionRef.current?.cwd ?? workspaceRef.current;
        await ipc.sendPrompt(target, text, attachments);
        return true;
      } catch (error) {
        requestStart.current = null;
        setBanner({ tone: "error", text: String(error) });
        return false;
      }
    },
    [],
  );

  const steer = useCallback(
    async (text: string, attachments: AttachmentInput[] = []): Promise<boolean> => {
      setBanner(null);
      lastActivity.current = Date.now();
      requestStart.current = performance.now();
      try {
        const target = sessionRef.current?.cwd ?? workspaceRef.current;
        await ipc.steerRun(target, text, attachments);
        return true;
      } catch (error) {
        requestStart.current = null;
        setBanner({ tone: "error", text: String(error) });
        return false;
      }
    },
    [],
  );

  const queueFollowUp = useCallback(
    async (text: string, attachments: AttachmentInput[] = []): Promise<boolean> => {
      setBanner(null);
      lastActivity.current = Date.now();
      requestStart.current = performance.now();
      try {
        const target = sessionRef.current?.cwd ?? workspaceRef.current;
        await ipc.followUp(target, text, attachments);
        queueId.current += 1;
        setQueued((current) => [...current, { id: queueId.current, text }]);
        return true;
      } catch (error) {
        requestStart.current = null;
        setBanner({ tone: "error", text: String(error) });
        return false;
      }
    },
    [],
  );

  const sendReview = useCallback(
    async (text: string): Promise<boolean> =>
      transcript.running ? queueFollowUp(text) : send(text),
    [queueFollowUp, send, transcript.running],
  );

  const decidePermission = useCallback(async (requestId: string, decision: PermissionDecision) => {
    lastActivity.current = Date.now();
    try {
      await ipc.respondPermission(requestId, decision);
      setPermissions((current) => dequeuePermission(current, requestId));
    } catch (error) {
      setBanner({ tone: "error", text: `Could not answer the request: ${String(error)}` });
    }
  }, []);

  const changeAutoApprove = useCallback(async (enabled: boolean) => {
    lastActivity.current = Date.now();
    try {
      await ipc.setPermissionMode(enabled ? "allow" : "ask");
      setAutoApprove(enabled);
    } catch (error) {
      setBanner({ tone: "error", text: `Could not change permissions: ${String(error)}` });
    }
  }, []);

  const changePlanMode = useCallback(
    async (enabled: boolean) => {
      if (!planModeSupported) {
        setBanner({
          tone: "warn",
          text: "Plan mode needs a newer codie sidecar. Rebuild the CLI and restart the app.",
        });
        return;
      }
      if (runningRef.current || permissionsRef.current.length > 0) {
        setBanner({
          tone: "warn",
          text: "Finish the active run or approval before changing modes.",
        });
        return;
      }
      try {
        await ipc.setPlanMode(enabled);
        setPlanMode(enabled);
        void ipc.refreshState().catch(() => undefined);
      } catch (error) {
        const message = String(error);
        setBanner({
          tone: "error",
          text: message.includes("set_plan_mode")
            ? "Plan mode needs a newer codie sidecar. Rebuild the CLI and restart the app."
            : `Could not change plan mode: ${message}`,
        });
      }
    },
    [ipc, planModeSupported],
  );



  /** Writes one config value and waits for the sidecar to confirm the write. */
  const writeConfigVerified = useCallback(
    async (key: string, value: string): Promise<void> => {
      const record = await awaitResponse(
        `set_config ${key}`,
        (candidate) => {
          if (candidate.command !== "set_config") {
            return false;
          }
          if (!candidate.success) {
            return true;
          }
          const data = candidate.data as
            | { key?: string; value?: string }
            | null
            | undefined;
          return data?.key === key && data?.value === value;
        },
        () => ipc.setConfigValue(key, value),
      );
      if (!record.success) {
        throw new Error(
          record.error?.message ?? record.error?.code ?? `could not save ${key}`,
        );
      }
    },
    [awaitResponse, ipc],
  );

  const applyConfig = useCallback(
    async (key: string, value: string): Promise<boolean> => {
      if (!connected) {
        setSettingsNotice({ tone: "error", text: "Connect before editing configuration." });
        return false;
      }
      if (runningRef.current || permissionsRef.current.length > 0) {
        setSettingsNotice({
          tone: "error",
          text: "Finish the active run or pending approval before changing settings.",
        });
        return false;
      }
      setSettingsNotice(null);
      try {
        await writeConfigVerified(key, value);
        return true;
      } catch (error) {
        setSettingsNotice({ tone: "error", text: String(error) });
        return false;
      }
    },
    [connected, writeConfigVerified],
  );

  /** Asks the running sidecar for its actual state and waits for the reply. */
  const readRunningState = useCallback(async (): Promise<SessionState> => {
    const record = await awaitResponse(
      "get_state",
      (candidate) => candidate.command === "get_state",
      () => ipc.refreshState(),
    );
    if (!record.success) {
      throw new Error(record.error?.message ?? record.error?.code ?? "could not read state");
    }
    return record.data as unknown as SessionState;
  }, [awaitResponse, ipc]);

  /** Switches the running model and returns what the sidecar actually applied. */
  const switchModelVerified = useCallback(
    async (
      provider: string,
      model: string,
    ): Promise<{ provider: string; model: string }> => {
      const record = await awaitResponse(
        "set_model",
        (candidate) => {
          if (candidate.command !== "set_model") {
            return false;
          }
          if (!candidate.success) {
            return true;
          }
          const data = candidate.data as { model?: { model?: string } } | null | undefined;
          return data?.model?.model === model;
        },
        () => ipc.setModel(model, provider),
      );
      if (!record.success) {
        throw new Error(record.error?.message ?? record.error?.code ?? "model switch failed");
      }
      const applied = (record.data as
        | { model?: { provider?: string; model?: string } }
        | null
        | undefined)?.model;
      if (!applied?.provider || !applied.model) {
        throw new Error("the sidecar did not report the switched model");
      }
      if (applied.provider !== provider || applied.model !== model) {
        throw new Error(
          `The sidecar switched to ${applied.provider}/${applied.model} instead of ${provider}/${model}.`,
        );
      }
      return { provider: applied.provider, model: applied.model };
    },
    [awaitResponse, ipc],
  );

  /**
   * Restarts this tab's sidecar, then confirms the running provider/model
   * matches `expected` when the restart was meant to apply a selection.
   */
  const restartSession = useCallback(
    async (expected?: ModelOverride, note?: string): Promise<boolean> => {
      const current = sessionRef.current;
      if (!current) {
        return false;
      }
      cancelScheduledRestart();
      if (runningRef.current || permissionsRef.current.length > 0) {
        setSettingsNotice({
          tone: "error",
          text: "Finish the active run or pending approval before restarting.",
        });
        return false;
      }
      await disconnect();
      await connectTo(current.cwd, resumeIdFor(current, transcriptDepthRef.current));
      setRestartRequired(false);
      if (!expected) {
        setSettingsNotice({ tone: "ok", text: "Session restarted with the new configuration." });
        return true;
      }
      try {
        const next = await readRunningState();
        if (!selectionMatchesRunning(expected, next.model)) {
          setSettingsNotice({
            tone: "error",
            text: `Requested ${expected.provider}/${expected.model}, but the session is running ${next.model.provider}/${next.model.model}.`,
          });
          return false;
        }
        setSettingsNotice({
          tone: "ok",
          text: `${note ? `${note} ` : ""}Running ${next.model.provider}/${next.model.model}.`,
        });
        void ipc.requestCatalog().catch(() => undefined);
        return true;
      } catch (error) {
        setSettingsNotice({
          tone: "error",
          text: `Session restarted, but the running model could not be verified: ${String(error)}`,
        });
        return false;
      }
    },
    [cancelScheduledRestart, connectTo, disconnect, ipc, readRunningState],
  );

  /**
   * Applies a provider/model selection from Settings.
   *
   * `default` keeps today's behavior: `config.toml` is the source of truth, and
   * a provider change restarts and verifies the running sidecar. `workspace`
   * records the choice for this workspace only, so other tabs and the CLI are
   * untouched; a provider change then restarts just this tab with the override
   * as flags.
   */
  const saveModelSelection = useCallback(
    async (selection: ModelSelection): Promise<boolean> => {
      const model = selection.model.trim();
      const runningProvider = state?.model.provider ?? config?.provider ?? null;
      const runningModel = state?.model.model ?? config?.model ?? null;
      const plan = planModelChange({
        connected,
        running: runningRef.current,
        pendingApprovals: permissionsRef.current.length,
        runningProvider,
        selectedProvider: selection.provider,
        runningModel,
        selectedModel: model,
      });
      if (plan.kind === "blocked") {
        setSettingsNotice({
          tone: "error",
          text:
            plan.reason === "disconnected"
              ? "Connect before changing the model."
              : "Finish the active run or pending approval before changing the model.",
        });
        return false;
      }
      const workspacePath = sessionRef.current?.cwd ?? workspaceRef.current;
      const hadOverride = overrideRef.current !== null;

      if (selection.scope === "default") {
        // Dropping the override lets the workspace follow config.toml again.
        if (hadOverride && workspacePath) {
          clearModelOverride(workspacePath);
          setOverride(null);
        }
        if (plan.kind === "restart") {
          setSettingsNotice({
            tone: "ok",
            text: `Saving ${selection.provider}/${plan.model}…`,
          });
          orchestratingSelection.current = true;
          try {
            await writeConfigVerified("provider", selection.provider);
            await writeConfigVerified("model", plan.model);
          } catch (error) {
            orchestratingSelection.current = false;
            setSettingsNotice({ tone: "error", text: String(error) });
            return false;
          }
          orchestratingSelection.current = false;
          return restartSession({ provider: selection.provider, model: plan.model });
        }
        if (plan.kind === "none") {
          if (hadOverride) {
            // The running sidecar still has the override flags, so restart this
            // tab to pick up config.toml.
            const current = sessionRef.current;
            const resume = resumeIdFor(current, transcriptDepthRef.current);
            cancelScheduledRestart();
            await disconnect();
            await connectTo(workspacePath, resume, null);
            setRestartRequired(false);
            setSettingsNotice({
              tone: "ok",
              text: "This workspace now follows config.toml.",
            });
          }
          return true;
        }
        setSettingsNotice(null);
        try {
          const applied = await switchModelVerified(plan.provider, plan.model);
          await writeConfigVerified("model", applied.model);
          setSettingsNotice({
            tone: "ok",
            text: `Running ${applied.provider}/${applied.model}.`,
          });
          return true;
        } catch (error) {
          setSettingsNotice({ tone: "error", text: String(error) });
          return false;
        }
      }

      if (!workspacePath) {
        setSettingsNotice({ tone: "error", text: "Connect a workspace before scoping a model." });
        return false;
      }
      if (plan.kind === "restart") {
        // A provider change needs a new process. Restarting only this tab keeps
        // the other tabs on their own selection.
        const next: ModelOverride = { provider: selection.provider, model: plan.model };
        const current = sessionRef.current;
        const resume = resumeIdFor(current, transcriptDepthRef.current);
        saveModelOverride(workspacePath, next);
        setOverride(next);
        cancelScheduledRestart();
        await disconnect();
        await connectTo(workspacePath, resume, next);
        setRestartRequired(false);
        try {
          const nextState = await readRunningState();
          if (!selectionMatchesRunning(next, nextState.model)) {
            setSettingsNotice({
              tone: "error",
              text: `This workspace requested ${next.provider}/${next.model}, but the session is running ${nextState.model.provider}/${nextState.model.model}.`,
            });
            return false;
          }
          setSettingsNotice({
            tone: "ok",
            text: `This workspace now uses ${nextState.model.provider}/${nextState.model.model}.`,
          });
          void ipc.requestCatalog().catch(() => undefined);
          return true;
        } catch (error) {
          setSettingsNotice({
            tone: "error",
            text: `This workspace restarted, but the running model could not be verified: ${String(error)}`,
          });
          return false;
        }
      }
      if (plan.kind === "none") {
        // Nothing to switch, but the scope choice still has to be recorded.
        const next: ModelOverride = { provider: selection.provider, model };
        saveModelOverride(workspacePath, next);
        setOverride(next);
        setSettingsNotice({
          tone: "ok",
          text: `This workspace now uses ${next.provider}/${next.model}.`,
        });
        return true;
      }
      setSettingsNotice(null);
      try {
        const applied = await switchModelVerified(selection.provider, plan.model);
        const next: ModelOverride = { provider: applied.provider, model: applied.model };
        saveModelOverride(workspacePath, next);
        setOverride(next);
        setSettingsNotice({
          tone: "ok",
          text: `This workspace now uses ${next.provider}/${next.model}.`,
        });
        return true;
      } catch (error) {
        setSettingsNotice({ tone: "error", text: String(error) });
        return false;
      }
    },
    [
      cancelScheduledRestart,
      config?.model,
      config?.provider,
      connectTo,
      connected,
      disconnect,
      ipc,
      readRunningState,
      restartSession,
      state?.model,
      switchModelVerified,
      writeConfigVerified,
    ],
  );

  const saveKey = useCallback(
    async (provider: string, key: string, verify: boolean) => {
      if (!connected) {
        setSettingsNotice({ tone: "error", text: "Connect before saving an API key." });
        return;
      }
      if (runningRef.current || permissionsRef.current.length > 0) {
        setSettingsNotice({
          tone: "error",
          text: "Finish the active run or pending approval before changing credentials.",
        });
        return;
      }
      setSettingsNotice(null);
      try {
        await ipc.setAuthKey(provider, key, verify);
      } catch (error) {
        setSettingsNotice({ tone: "error", text: String(error) });
      }
    },
    [connected],
  );

  const logout = useCallback(
    async (provider: string) => {
      setSettingsNotice(null);
      try {
        await ipc.logoutProvider(provider);
      } catch (error) {
        setSettingsNotice({ tone: "error", text: String(error) });
      }
    },
    [],
  );

  restartAction.current = () => {
    void restartSession();
  };

  const openConfig = useCallback(() => {
    void openConfigFile().catch((error: unknown) => {
      setSettingsNotice({ tone: "error", text: String(error) });
    });
  }, []);

  const finishOnboarding = useCallback(() => {
    localStorage.setItem(ONBOARDING_KEY, "done");
    setOnboardingOpen(false);
    setSettingsNotice(null);
    if (restartRequired) {
      void restartSession();
    }
  }, [restartRequired, restartSession]);

  const lastUserText = useMemo(() => {
    for (let index = transcript.entries.length - 1; index >= 0; index -= 1) {
      const message = transcript.entries[index].message;
      if (message.role === "user") {
        return textOf(message.content);
      }
    }
    return "";
  }, [transcript.entries]);

  const retry = useCallback(() => {
    if (!connected || !lastUserText) {
      return;
    }
    if (transcript.running) {
      setBanner({ tone: "warn", text: "Stop the active run before retrying." });
      return;
    }
    void send(lastUserText);
  }, [connected, lastUserText, send, transcript.running]);

  const reveal = useCallback((path: string) => {
    const root = sessionRef.current?.cwd ?? workspaceRef.current;
    if (!root) {
      return;
    }
    void revealPath(root, path).catch((error: unknown) => {
      setBanner({ tone: "error", text: String(error) });
    });
  }, []);

  const openUrl = useCallback((url: string) => {
    void openExternal(url).catch((error: unknown) => {
      setBanner({ tone: "error", text: String(error) });
    });
  }, []);

  const stop = useCallback(async () => {
    try {
      await ipc.abortRun();
    } catch (error) {
      setBanner({ tone: "warn", text: String(error) });
    }
  }, []);

  const changeSubagentMode = useCallback(async (mode: SubagentMode) => {
    try {
      await ipc.setSubagents(mode);
    } catch (error) {
      setBanner({ tone: "error", text: `Could not change delegation: ${String(error)}` });
    }
  }, []);

  const changeSubagentParallel = useCallback(async (limit: number) => {
    try {
      await ipc.setSubagents(null, limit);
    } catch (error) {
      setBanner({ tone: "error", text: `Could not change parallelism: ${String(error)}` });
    }
  }, []);

  const stopSubagent = useCallback(async (callId: string) => {
    try {
      await ipc.cancelSubagent(callId);
      setBanner({ tone: "info", text: "Cancelling the subagent…" });
    } catch (error) {
      setBanner({ tone: "warn", text: `Could not stop the subagent: ${String(error)}` });
    }
  }, []);

  const toggleSubagents = useCallback((enabled: boolean) => {
    setSubagentEnabled(enabled);
    setRestartRequired(true);
    setSettingsNotice({
      tone: "ok",
      text: enabled
        ? "Subagents enabled for this app. Restart the session to apply."
        : "Subagents disabled for this app. Restart the session to apply.",
    });
  }, []);

  const changeSubagentParallelPreference = useCallback((limit: number) => {
    const next = Math.min(8, Math.max(1, Math.round(limit)));
    setSubagentParallel(next);
    setRestartRequired(true);
    setSettingsNotice({
      tone: "ok",
      text: `Subagent parallelism set to ${next}. Restart the session to apply.`,
    });
  }, []);

  const startNewSession = useCallback(async () => {
    if (!connected) {
      return;
    }
    if (runningRef.current || permissionsRef.current.length > 0) {
      setBanner({
        tone: "warn",
        text: "Finish the active run or pending approval before starting a new session.",
      });
      return;
    }
    try {
      await ipc.newSession();
    } catch (error) {
      setBanner({ tone: "error", text: String(error) });
    }
  }, [connected]);

  const switchWorkspace = useCallback(
    async (target: string) => {
      if (runningRef.current || permissionsRef.current.length > 0) {
        setBanner({
          tone: "warn",
          text: "Finish the active run or pending approval before switching workspaces.",
        });
        return;
      }
      if (connected) {
        await disconnect();
      }
      await connectTo(target);
    },
    [connected, connectTo, disconnect],
  );

  const notifyGitChange = useCallback((root: string | null, fallback: string) => {
    window.dispatchEvent(new CustomEvent("codie-git", { detail: root || fallback }));
  }, []);

  const checkoutGitBranch = useCallback(
    async (branch: string) => {
      if (runningRef.current || permissionsRef.current.length > 0) {
        throw new Error("Finish the active run or approval before switching branches.");
      }
      const target = sessionRef.current?.cwd ?? workspaceRef.current;
      if (!target) {
        throw new Error("Connect a workspace before switching branches.");
      }
      const info = await switchGitBranch(target, branch);
      setProject(info);
      notifyGitChange(info.root, target);
    },
    [notifyGitChange],
  );

  const createGitBranchAtHead = useCallback(
    async (branch: string) => {
      if (runningRef.current || permissionsRef.current.length > 0) {
        throw new Error("Finish the active run or approval before creating a branch.");
      }
      const target = sessionRef.current?.cwd ?? workspaceRef.current;
      if (!target) {
        throw new Error("Connect a workspace before creating a branch.");
      }
      const info = await createGitBranch(target, branch);
      setProject(info);
      notifyGitChange(info.root, target);
    },
    [notifyGitChange],
  );

  const resumeSession = useCallback(
    async (summary: SessionSummary) => {
      if (runningRef.current || permissionsRef.current.length > 0) {
        setBanner({
          tone: "warn",
          text: "Finish the active run or pending approval before switching sessions.",
        });
        return;
      }
      if (connected && sessionRef.current?.sessionId === summary.id) {
        return;
      }
      if (connected) {
        await disconnect();
      }
      setWorkspace(summary.cwd);
      await connectTo(summary.cwd, summary.id);
    },
    [connected, connectTo, disconnect],
  );

  const openChildSession = useCallback(
    async (sessionId: string) => {
      const cwd = sessionRef.current?.cwd ?? workspaceRef.current;
      if (!cwd) {
        return;
      }
      if (runningRef.current || permissionsRef.current.length > 0) {
        setBanner({
          tone: "warn",
          text: "Finish the active run or pending approval before opening a child session.",
        });
        return;
      }
      try {
        const found = (await listSessions([cwd])).find((entry) => entry.id === sessionId);
        if (!found) {
          setBanner({
            tone: "warn",
            text: "That subagent session was not persisted. Its summary remains in the task card.",
          });
          return;
        }
        await resumeSession(found);
      } catch (error) {
        setBanner({ tone: "error", text: `Could not open the subagent session: ${String(error)}` });
      }
    },
    [resumeSession],
  );

  const actions = useMemo<ChatActions>(
    () => ({
      reveal,
      openUrl,
      retry,
      openSession: (sessionId) => void openChildSession(sessionId),
      stopSubagent: (callId) => void stopSubagent(callId),
    }),
    [openChildSession, openUrl, retry, reveal, stopSubagent],
  );

  const renameSessionEntry = useCallback(
    async (summary: SessionSummary, name: string) => {
      const wasActive = connected && sessionRef.current?.sessionId === summary.id;
      try {
        await renameSession(summary.path, name);
        setSessions((current) =>
          current.map((entry) => (entry.id === summary.id ? { ...entry, name } : entry)),
        );
        if (wasActive) {
          // The sidecar holds its own copy of the session; restart it so the
          // appended name entry becomes the branch it appends to next.
          await disconnect();
          await connectTo(summary.cwd, summary.id);
        }
      } catch (error) {
        setBanner({ tone: "error", text: `Could not rename the session: ${String(error)}` });
      }
    },
    [connectTo, connected, disconnect],
  );

  const exportSessionEntry = useCallback(async (summary: SessionSummary) => {
    try {
      const target = await exportSession(
        summary.path,
        `codie-${summary.id.slice(0, 8)}.html`,
      );
      if (target === null) {
        return;
      }
      setBanner({ tone: "info", text: `Exported ${summary.id.slice(0, 8)} to ${target}` });
    } catch (error) {
      setBanner({ tone: "error", text: `Could not export the session: ${String(error)}` });
    }
  }, []);

  const deleteSessionEntry = useCallback(
    async (summary: SessionSummary) => {
      const wasActive = sessionRef.current?.sessionId === summary.id;
      try {
        await deleteSession(summary.path);
        setSessions((current) => current.filter((entry) => entry.id !== summary.id));
        if (wasActive) {
          // The sidecar owns the deleted file; stop it and open a fresh session
          // in the same workspace so appends do not target a missing path.
          await disconnect();
          await connectTo(summary.cwd);
        }
      } catch (error) {
        setBanner({ tone: "error", text: `Could not delete the session: ${String(error)}` });
      }
    },
    [connectTo, disconnect],
  );

  const idleStop = useCallback(async () => {
    if (runningRef.current || permissionsRef.current.length > 0) {
      return;
    }
    autoConnectPaused.current = true;
    stopping.current = true;
    try {
      await ipc.stopSession();
    } catch {
      // The sidecar may already be gone.
    }
    setConnected(false);
    setSession(null);
    setState(null);
    setProject(null);
    setConfig(null);
    setQueued([]);
    setPermissions([]);
    setAutoApprove(false);
    setPlanMode(false);
    setCatalog(null);
    setAuth(null);
    setSubagentStatus(null);
    setRestartRequired(false);
    setSettingsNotice(null);
    dispatchTranscript({ type: "settled" });
    setBanner({
      tone: "warn",
      text: `Disconnected after ${idleMinutes} minutes of inactivity. The session was saved; resume it from Sessions.`,
    });
  }, [idleMinutes]);

  const openWorkspace = useCallback(async () => {
    try {
      const selection = await openDialog({
        directory: true,
        multiple: false,
        title: "Open workspace",
      });
      if (typeof selection !== "string") {
        return;
      }
      await switchWorkspace(selection);
    } catch (error) {
      setBanner({ tone: "error", text: String(error) });
    }
  }, [switchWorkspace]);

  const newWindow = useCallback(() => {
    const target = sessionRef.current?.cwd ?? workspaceRef.current;
    void openNewWindow(target).catch((error: unknown) => {
      setBanner({ tone: "error", text: `Could not open a new window: ${String(error)}` });
    });
  }, []);

  const sessionBusy = transcript.running || permissions.length > 0;

  const compactSession = useCallback(
    async (instructions: string | null) => {
      if (!connected) {
        return;
      }
      setCompactBusy(true);
      try {
        await ipc.compactContext(instructions);
      } catch (error) {
        setCompactBusy(false);
        setBanner({ tone: "error", text: `Could not compact the context: ${String(error)}` });
      }
    },
    [connected, ipc],
  );

  const switchBranch = useCallback(
    async (entryId: string) => {
      if (sessionBusy) {
        setBanner({ tone: "warn", text: "Finish the run or approval before switching branches." });
        return;
      }
      try {
        await ipc.setLeaf(entryId);
      } catch (error) {
        setBanner({ tone: "error", text: `Could not switch branches: ${String(error)}` });
      }
    },
    [ipc, sessionBusy],
  );

  const forkBranch = useCallback(
    async (entryId: string | null) => {
      if (sessionBusy) {
        setBanner({ tone: "warn", text: "Finish the run or approval before forking the session." });
        return;
      }
      try {
        await ipc.forkSession(entryId);
      } catch (error) {
        setBanner({ tone: "error", text: `Could not fork the session: ${String(error)}` });
      }
    },
    [ipc, sessionBusy],
  );

  const cloneCurrentSession = useCallback(async () => {
    if (sessionBusy) {
      setBanner({ tone: "warn", text: "Finish the run or approval before cloning the session." });
      return;
    }
    try {
      await ipc.cloneSession();
    } catch (error) {
      setBanner({ tone: "error", text: `Could not clone the session: ${String(error)}` });
    }
  }, [ipc, sessionBusy]);

  const exportUsageCsv = useCallback(async () => {
    if (!stats) {
      return;
    }
    const rows = [
      ["field", "value"],
      ["session", session?.sessionId ?? "ephemeral"],
      ["branch_tokens", String(stats.totals.total_tokens)],
      ["input_tokens", String(stats.totals.input)],
      ["output_tokens", String(stats.totals.output)],
      ["cache_read_tokens", String(stats.totals.cache_read)],
      ["cache_write_tokens", String(stats.totals.cache_write)],
      ["cost_usd", (stats.totals.cost.total / 1_000_000_000).toFixed(6)],
      [],
      ["turn", "model", "input", "output", "cost_usd"],
    ];
    let index = 0;
    for (const entry of transcript.entries) {
      const message = entry.message;
      if (message.role !== "assistant") {
        continue;
      }
      index += 1;
      rows.push([
        String(index),
        message.model,
        String(message.usage.input),
        String(message.usage.output),
        (message.usage.cost.total / 1_000_000_000).toFixed(6),
      ]);
    }
    const csv = rows
      .map((row) => row.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(","))
      .join("\n");
    try {
      const target = await saveTextReport({
        title: "Export usage",
        fileName: `codie-usage-${(session?.sessionId ?? "session").slice(0, 8)}.csv`,
        contents: csv,
      });
      if (target === null) {
        return;
      }
      setBanner({ tone: "info", text: `Exported usage to ${target}` });
    } catch (error) {
      setBanner({ tone: "error", text: `Could not export usage: ${String(error)}` });
    }
  }, [session?.sessionId, stats, transcript.entries]);

  const canExport = useMemo(
    () => hasExportableMessages(transcript.entries),
    [transcript.entries],
  );

  const exportChatMarkdown = useCallback(async () => {
    if (!hasExportableMessages(transcript.entries)) {
      setBanner({ tone: "warn", text: "There is nothing to export yet." });
      return;
    }
    try {
      const meta = {
        sessionId: session?.sessionId ?? null,
        workspace: session?.cwd ?? workspace,
      };
      const target = await saveTextReport({
        title: "Export chat",
        fileName: exportFileName(meta.sessionId, "md"),
        contents: transcriptToMarkdown(transcript.entries, meta),
      });
      if (target === null) {
        return;
      }
      setBanner({ tone: "info", text: `Exported chat to ${target}` });
    } catch (error) {
      setBanner({ tone: "error", text: `Could not export the chat: ${String(error)}` });
    }
  }, [session?.cwd, session?.sessionId, transcript.entries, workspace]);

  const exportChatPdf = useCallback(async () => {
    if (!hasExportableMessages(transcript.entries)) {
      setBanner({ tone: "warn", text: "There is nothing to export yet." });
      return;
    }
    if (printClearTimer.current !== null) {
      window.clearTimeout(printClearTimer.current);
      printClearTimer.current = null;
    }
    const clear = () => {
      if (printClearTimer.current !== null) {
        window.clearTimeout(printClearTimer.current);
        printClearTimer.current = null;
      }
      setPrinting(false);
    };
    setPrinting(true);
    window.addEventListener("afterprint", clear, { once: true });
    try {
      // Let React commit the print-only document before the webview prints.
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      await printWindow();
    } catch (error) {
      window.removeEventListener("afterprint", clear);
      setPrinting(false);
      setBanner({ tone: "error", text: `Could not open the print dialog: ${String(error)}` });
      return;
    }
    // `afterprint` is not guaranteed on every platform, so clear eventually.
    printClearTimer.current = window.setTimeout(() => {
      window.removeEventListener("afterprint", clear);
      clear();
    }, PRINT_DOCUMENT_TIMEOUT_MS);
  }, [transcript.entries]);

  const showSettings = useCallback(
    (pane?: SettingsPaneId) => {
      if (pane) {
        setSettingsPaneRequest((current) => ({ pane, nonce: (current?.nonce ?? 0) + 1 }));
      }
      setSettingsOpen(true);
      setSettingsNotice(null);
      loadSettingsData();
    },
    [loadSettingsData],
  );

  const openSettings = useCallback(() => showSettings(), [showSettings]);
  const openModelSettings = useCallback(() => showSettings("models"), [showSettings]);

  const cycleTheme = useCallback(() => {
    const names = ["system", ...themes.map((theme) => theme.name)];
    const index = names.indexOf(themeName);
    setThemeName(names[(index + 1) % names.length]);
  }, [themeName, themes]);

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = [
      {
        id: "new-window",
        label: "New window",
        hint: "⌘⇧N",
        run: newWindow,
      },
      {
        id: "details",
        label: detailsOpen ? "Hide inspector" : "Show inspector",
        hint: "⌘I",
        run: () => setDetailsOpen((value) => !value),
      },
      {
        id: "focus",
        label: "Focus the composer",
        run: () => setFocusSignal((value) => value + 1),
      },
      {
        id: "pane-changes",
        label: paneLayout.panes.changes ? "Hide changes pane" : "Show changes pane",
        hint: "⌘⇧G",
        run: () => togglePane("changes"),
      },
      {
        id: "pane-files",
        label: paneLayout.panes.files ? "Hide files pane" : "Show files pane",
        hint: "⌘⇧E",
        run: () => togglePane("files"),
      },
      {
        id: "pane-terminal",
        label: paneLayout.panes.terminal ? "Hide terminal pane" : "Show terminal pane",
        hint: "⌃`",
        run: () => togglePane("terminal"),
      },
      {
        id: "pane-reset",
        label: "Reset pane layout",
        run: resetPanes,
      },
      {
        id: "theme",
        label: "Cycle color theme",
        run: cycleTheme,
      },
      {
        id: "open-workspace",
        label: "Open workspace…",
        hint: "⌘O",
        run: () => void openWorkspace(),
      },
      {
        id: "settings",
        label: "Settings…",
        hint: "⌘,",
        run: openSettings,
      },
      {
        id: "export-markdown",
        label: "Export chat as Markdown",
        disabled: !canExport,
        run: () => void exportChatMarkdown(),
      },
      {
        id: "export-pdf",
        label: "Export chat as PDF…",
        disabled: !canExport,
        run: () => void exportChatPdf(),
      },
    ];

    if (connected) {
      list.push({
        id: "new-session",
        label: "New session",
        hint: "⌘N",
        run: () => void startNewSession(),
      });
      list.push({
        id: "session-tree",
        label: "Session tree…",
        disabled: transcript.running,
        run: () => setTreeOpen(true),
      });
      list.push({
        id: "clone-session",
        label: "Clone session",
        disabled: sessionBusy,
        run: () => void cloneCurrentSession(),
      });
      list.push({
        id: "fork-session",
        label: "Fork current branch",
        disabled: sessionBusy,
        run: () => void forkBranch(null),
      });
      list.push({
        id: "compact",
        label: "Compact context…",
        disabled: transcript.running,
        run: () => setCompactOpen(true),
      });
      list.push({
        id: "usage",
        label: "Usage…",
        disabled: !stats,
        run: () => setUsageOpen(true),
      });
      list.push({
        id: "find",
        label: "Find in transcript…",
        hint: "⌘F",
        run: () => {
          setSearchOpen(true);
          setSearchNonce((value) => value + 1);
        },
      });
      list.push({
        id: "collapse-all",
        label: "Collapse all tools and reasoning",
        run: () => setCollapseEpoch((value) => value + 1),
      });
      list.push({
        id: "stop",
        label: "Stop the active run",
        disabled: !transcript.running,
        run: () => void stop(),
      });
      list.push({
        id: "auto-approve",
        label: autoApprove ? "Turn off auto-approve" : "Auto-approve mutations…",
        run: () => void changeAutoApprove(!autoApprove),
      });
      list.push({
        id: "plan-mode",
        label: planMode ? "Switch to Build mode" : "Switch to Plan mode",
        hint: "⌘⇧P",
        disabled: sessionBusy,
        run: () => void changePlanMode(!planMode),
      });
      for (const mode of ["off", "auto", "force"] as SubagentMode[]) {
        list.push({
          id: `subagents-${mode}`,
          label: `Subagents: ${mode}${subagents?.mode === mode ? " (current)" : ""}`,
          disabled: !subagents?.active || subagents.mode === mode,
          run: () => void changeSubagentMode(mode),
        });
      }
      list.push({
        id: "subagents-settings",
        label: "Subagent settings…",
        run: openSettings,
      });
      list.push({
        id: "disconnect",
        label: "Disconnect the workspace",
        run: () => void disconnect(),
      });
    } else {
      list.push({
        id: "connect",
        label: workspace.trim() ? `Connect ${workspace.trim()}` : "Connect a workspace",
        disabled: connecting || !workspace.trim(),
        run: () => void connect(),
      });
    }

    list.push({
      id: "clear-diagnostics",
      label: "Clear diagnostics",
      disabled: stderr.length === 0,
      run: () => setStderr([]),
    });
    return list;
  }, [
    autoApprove,
    changeAutoApprove,
    changePlanMode,
    changeSubagentMode,
    connected,
    connecting,
    cycleTheme,
    detailsOpen,
    cloneCurrentSession,
    disconnect,
    forkBranch,
    newWindow,
    openSettings,
    openWorkspace,
    paneLayout.panes.changes,
    paneLayout.panes.files,
    paneLayout.panes.terminal,
    planMode,
    resetPanes,
    sessionBusy,
    startNewSession,
    stats,
    stderr.length,
    stop,
    subagents,
    togglePane,
    transcript.running,
    workspace,
    canExport,
    exportChatMarkdown,
    exportChatPdf,
  ]);

  const menuActions = useRef({ startNewSession, openWorkspace, openSettings, newWindow });
  menuActions.current = { startNewSession, openWorkspace, openSettings, newWindow };

  useEffect(() => {
    let stop: (() => void) | undefined;
    let disposed = false;
    listen<string>("menu://action", (event) => {
      if (!activeRef.current) {
        return;
      }
      if (event.payload === "command-palette") {
        setPaletteOpen(true);
      } else if (event.payload === "toggle-details") {
        setDetailsOpen((open) => !open);
      } else if (event.payload === "new-window") {
        menuActions.current.newWindow();
      } else if (event.payload === "new-session") {
        void menuActions.current.startNewSession();
      } else if (event.payload === "open-workspace") {
        void menuActions.current.openWorkspace();
      } else if (event.payload === "settings") {
        menuActions.current.openSettings();
      }
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          stop = unlisten;
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);

  useEffect(() => {
    const onOpenFile = (event: Event) => {
      if (!activeRef.current) {
        return;
      }
      const detail = (event as CustomEvent<{ path?: string; line?: number; workspace?: string }>)
        .detail;
      if (!detail?.path) {
        return;
      }
      if (detail.workspace && detail.workspace !== workspaceRef.current) {
        return;
      }
      setOpenFileRequest((current) => ({
        path: detail.path as string,
        line: detail.line,
        workspace: detail.workspace,
        nonce: (current?.nonce ?? 0) + 1,
      }));
    };
    window.addEventListener("codie-open-file", onOpenFile);
    return () => window.removeEventListener("codie-open-file", onOpenFile);
  }, [setPaneVisible]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!activeRef.current) {
        return;
      }
      const modifier = event.metaKey || event.ctrlKey;
      if (modifier && !event.shiftKey && event.key.toLowerCase() === "f") {
        // Let CodeMirror's search keymap handle find inside the file editor.
        if ((event.target as HTMLElement | null)?.closest?.(".file-editor")) {
          return;
        }
        event.preventDefault();
        setSearchOpen(true);
        setSearchNonce((value) => value + 1);
      } else if (modifier && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      } else if (modifier && !event.shiftKey && event.key.toLowerCase() === "i") {
        event.preventDefault();
        setDetailsOpen((open) => !open);
      } else if (modifier && event.shiftKey && event.key.toLowerCase() === "d") {
        event.preventDefault();
        setDetailsOpen((open) => !open);
      } else if (modifier && event.shiftKey && event.key.toLowerCase() === "e") {
        event.preventDefault();
        togglePane("files");
      } else if (modifier && event.shiftKey && event.key.toLowerCase() === "g") {
        event.preventDefault();
        togglePane("changes");
      } else if (modifier && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        void changePlanMode(!planMode);
      } else if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.code === "Backquote"
      ) {
        event.preventDefault();
        togglePane("terminal");
      } else if (modifier && event.key === ",") {
        event.preventDefault();
        openSettings();
      } else if (event.key === "Escape") {
        setSearchOpen(false);
        setPaletteOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [changePlanMode, openSettings, planMode, togglePane]);

  const firstPermission = activePermission(permissions);

  useEffect(() => {
    if (!firstPermission) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!activeRef.current || paletteOpen || settingsOpen) {
        return;
      }
      const modifier = event.metaKey || event.ctrlKey;
      if (!modifier) {
        return;
      }
      const target = event.target as HTMLElement | null;
      const editing = Boolean(
        target?.closest(".cm-editor, input, textarea, [contenteditable='true']"),
      );
      if (event.key === "Enter") {
        event.preventDefault();
        void decidePermission(
          firstPermission.id,
          event.shiftKey ? "allow_always" : "allow_once",
        );
      } else if (event.shiftKey && event.key === "Backspace" && !editing) {
        event.preventDefault();
        void decidePermission(firstPermission.id, "deny");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [decidePermission, firstPermission, paletteOpen, settingsOpen]);

  useEffect(() => {
    localStorage.setItem(IDLE_MINUTES_KEY, String(idleMinutes));
  }, [idleMinutes]);

  useEffect(() => {
    if (!connected || !active || idleMinutes === 0) {
      return;
    }
    const timer = window.setInterval(() => {
      if (runningRef.current || permissionsRef.current.length > 0) {
        return;
      }
      if (Date.now() - lastActivity.current < idleMinutes * 60_000) {
        return;
      }
      void idleStop();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [active, connected, idleMinutes, idleStop]);

  // Live delegated runs change state while the parent turn is active; the task
  // cards stream their own progress, but the inspector needs the run list.
  useEffect(() => {
    if (!connected || !transcript.running || !subagents?.active) {
      return;
    }
    const timer = window.setInterval(() => {
      void ipc.requestSubagents().catch(() => undefined);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [connected, subagents?.active, transcript.running]);

  useEffect(() => {
    if (!workspace || bootstrappedSessions.current) {
      return;
    }
    bootstrappedSessions.current = true;
    void refreshSessions(workspace);
  }, [refreshSessions, workspace]);

  // Report the bits the tab strip needs without lifting the whole pane state.
  useEffect(() => {
    onSnapshot(tabId, {
      workspace: session?.cwd ?? workspace,
      sessionId: session?.persisted ? session.sessionId : null,
      persisted: session?.persisted ?? false,
      running: transcript.running,
      pending: permissions.length,
      dirty: dirtyFiles,
    });
  }, [
    dirtyFiles,
    onSnapshot,
    permissions.length,
    session?.cwd,
    session?.persisted,
    session?.sessionId,
    tabId,
    transcript.running,
    workspace,
  ]);

  const resolvedTheme = resolveThemeName(themeName, systemDark);

  const displayName = useMemo(() => {
    const stored = localStorage.getItem("codie.displayName")?.trim();
    if (stored) {
      return stored;
    }
    const base = home.split(/[\\/]/).filter(Boolean).pop() ?? "";
    return base ? base.charAt(0).toUpperCase() + base.slice(1) : "";
  }, [home]);

  const sidecarVersion = binary?.version?.replace(/^codie\s+/i, "") ?? "";

  const modelLabel = useMemo(() => {
    const id = state?.model.model;
    if (!id) {
      return config?.model ?? "Model";
    }
    return catalog?.models.find((model) => model.id === id)?.name ?? id;
  }, [catalog?.models, config?.model, state?.model.model]);

  // The sidecar reports the *running* provider/model; settings edits the
  // persisted values, which only change after a restart. A workspace override
  // wins over both, because it is what this tab actually starts with.
  const settingsConfig = useMemo<EffectiveConfig | null>(() => {
    if (!config) {
      return null;
    }
    return {
      ...config,
      provider: override?.provider ?? storedConfig?.provider ?? config.provider,
      model: override?.model ?? storedConfig?.model ?? config.model,
      base_url: storedConfig?.baseUrl ?? config.base_url,
      extensions_disabled:
        storedConfig?.extensionsDisabled ?? config.extensions_disabled,
    };
  }, [config, override, storedConfig]);

  /** A workspace override means this tab is already off the global default. */
  const modelScope: ModelScope = override ? "workspace" : "default";

  // `get_catalog` only returns the running provider's models. Merge in the
  // full bundled catalog so switching providers shows every selectable model.
  const settingsCatalog = useMemo<Catalog | null>(() => {
    if (!catalog) {
      return null;
    }
    return {
      ...catalog,
      models: allModels.length > 0 ? allModels : catalog.models,
    };
  }, [allModels, catalog]);

  // While a run is active, show the activity row until answer text starts
  // streaming. Reasoning tokens and tool calls are not visible output, so
  // they must not leave the user staring at a lone blinking caret.
  const showWorking = useMemo(() => {
    if (!transcript.running) {
      return false;
    }
    const last = transcript.entries[transcript.entries.length - 1];
    if (!last || last.message.role !== "assistant" || last.message.stop_reason !== "pending") {
      return true;
    }
    return !textOf(last.message.content).trim();
  }, [transcript.entries, transcript.running]);

  // Before answer text arrives, distinguish reasoning from provider latency.
  const workingPhase = useMemo<WorkingPhase>(() => {
    for (let index = transcript.entries.length - 1; index >= 0; index -= 1) {
      const message = transcript.entries[index].message;
      if (message.role === "assistant") {
        return thinkingOf(message.content).trim() ? "thinking" : "waiting";
      }
    }
    return "waiting";
  }, [transcript.entries]);

  const visibleEntries = useMemo(
    () =>
      transcript.entries.filter(
        (entry) =>
          !(
            entry.message.role === "tool_result" &&
            transcript.tools[entry.message.tool_call_id]
          ),
      ),
    [transcript.entries, transcript.tools],
  );

  const deferredQuery = useDeferredValue(searchQuery);
  const searchMatches = useMemo<SearchMatch[]>(
    () => searchTranscript(visibleEntries, transcript.tools, deferredQuery),
    [deferredQuery, transcript.tools, visibleEntries],
  );

  useEffect(() => {
    setSearchIndex(0);
  }, [deferredQuery]);

  const activeMatch =
    searchMatches.length > 0
      ? searchMatches[Math.min(searchIndex, searchMatches.length - 1)] ?? null
      : null;
  const searchFocus = useMemo(
    () => (activeMatch ? { key: activeMatch.key, nonce: searchNonce } : null),
    [activeMatch?.key, searchNonce],
  );
  const searchMatchKeys = useMemo(
    () => new Set(searchMatches.map((match) => match.key)),
    [searchMatches],
  );

  const moveSearch = useCallback(
    (delta: number) => {
      if (searchMatches.length === 0) {
        return;
      }
      setSearchIndex((current) => {
        const next = (current + delta + searchMatches.length) % searchMatches.length;
        return next;
      });
      setSearchNonce((value) => value + 1);
    },
    [searchMatches.length],
  );

  return (
    <div className="app">
      <TopBar
        workspace={workspace}
        connected={connected}
        connecting={connecting}
        session={session}
        project={project}
        running={transcript.running}
        modelLabel={modelLabel}
        appVersion={sidecarVersion || runtime?.version || ""}
        displayName={displayName}
        detailsOpen={detailsOpen}
        recents={recents}
        panes={paneLayout.panes}
        onSwitchWorkspace={(target) => void switchWorkspace(target)}
        onBrowseWorkspace={() => void openWorkspace()}
        onSwitchBranch={checkoutGitBranch}
        onCreateBranch={createGitBranchAtHead}
        onTogglePane={togglePane}
        onResetPanes={resetPanes}
        onOpenSettings={openSettings}
        onOpenModelSettings={openModelSettings}
        onToggleDetails={() => setDetailsOpen((value) => !value)}
        onOpenPalette={() => setPaletteOpen(true)}
        canExport={canExport}
        onExportMarkdown={() => void exportChatMarkdown()}
        onExportPdf={() => void exportChatPdf()}
      />

      <WorkspaceLayout
        groupId={`${windowLabel}-${tabId}`}
        layout={paneLayout}
        onSizes={setPaneSizes}
        sidebarWidth={paneLayout.sidebarWidth}
        onSidebarWidth={setSidebarWidth}
        sidebar={
          <Sidebar
            connected={connected}
            connecting={connecting}
            session={session}
            workspace={workspace}
            busy={transcript.running || permissions.length > 0}
            sessions={sessions}
            sessionsLoading={sessionsLoading}
            search={sessionSearch}
            recents={recents}
            displayName={displayName}
            onSearch={setSessionSearch}
            onResume={(summary) => void resumeSession(summary)}
            onSwitchWorkspace={(target) => void switchWorkspace(target)}
            onBrowseWorkspace={() => void openWorkspace()}
            onNewSession={() => void startNewSession()}
            onRefreshSessions={() => void refreshSessions()}
            onRename={(summary, name) => void renameSessionEntry(summary, name)}
            onExport={(summary) => void exportSessionEntry(summary)}
            onDelete={(summary) => void deleteSessionEntry(summary)}
            onOpenSettings={openSettings}
          />
        }
        chat={
          <EditorTabs
            workspace={session?.cwd ?? workspace}
            openRequest={openFileRequest}
            chatRunning={transcript.running}
            appActive={active}
            onSendReview={sendReview}
            dark={resolvedTheme !== "light"}
            onDirtyCountChange={setDirtyFiles}
          >
            <main className="chat" data-theme={resolvedTheme}>
          {binary && !binary.found ? (
            <div className="auto-approve-warning" role="alert">
              <span>
                <strong>Codie is not installed.</strong> Install the CLI and recheck before
                connecting.
              </span>
              <button type="button" className="link-button" onClick={loadSettingsData}>
                Recheck
              </button>
            </div>
          ) : null}
          {autoApprove ? (
            <div className="auto-approve-warning" role="alert">
              <span>
                <strong>Auto-approve is on.</strong> Codie can edit files and run shell commands
                without asking for this session.
              </span>
              <button type="button" className="link-button" onClick={() => void changeAutoApprove(false)}>
                Turn off
              </button>
            </div>
          ) : null}
          {planMode ? (
            <div className="plan-mode-banner" role="status">
              <span>
                <strong>Plan mode is on.</strong> Codie will inspect the repository and propose a
                plan without editing files or running commands.
                {autoApprove ? " Plan mode overrides auto-approve." : ""}
              </span>
              <button
                type="button"
                className="link-button"
                disabled={sessionBusy}
                onClick={() => void changePlanMode(false)}
              >
                Switch to Build
              </button>
            </div>
          ) : null}
          {searchOpen ? (
            <div className="transcript-search" role="search">
              <input
                autoFocus
                value={searchQuery}
                placeholder="Find in transcript…"
                aria-label="Find in transcript"
                spellCheck={false}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    moveSearch(event.shiftKey ? -1 : 1);
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setSearchOpen(false);
                  }
                }}
              />
              <span className="transcript-search-count">
                {searchMatches.length > 0
                  ? `${Math.min(searchIndex + 1, searchMatches.length)}/${searchMatches.length} entries`
                  : searchQuery.trim()
                    ? "No matches"
                    : ""}
              </span>
              <button
                type="button"
                className="transcript-search-step"
                aria-label="Previous match"
                disabled={searchMatches.length === 0}
                onClick={() => moveSearch(-1)}
              >
                ↑
              </button>
              <button
                type="button"
                className="transcript-search-step"
                aria-label="Next match"
                disabled={searchMatches.length === 0}
                onClick={() => moveSearch(1)}
              >
                ↓
              </button>
              <button
                type="button"
                className="transcript-search-close"
                aria-label="Close search"
                onClick={() => setSearchOpen(false)}
              >
                ×
              </button>
            </div>
          ) : null}

          <Transcript
            entries={visibleEntries}
            tools={transcript.tools}
            dark={resolvedTheme !== "light"}
            workspace={session?.cwd ?? workspace}
            actions={actions}
            canRetry={!transcript.running && Boolean(lastUserText)}
            showWorking={showWorking}
            workingPhase={workingPhase}
            matchKeys={searchMatchKeys}
            activeMatchKey={activeMatch?.key ?? null}
            focus={searchFocus}
            collapseEpoch={collapseEpoch}
            resetKey={`${session?.sessionId ?? "welcome"}:${session?.cwd ?? workspace}`}
            empty={
              <Welcome
                key={`${session?.sessionId ?? "welcome"}:${session?.cwd ?? workspace}`}
                connected={connected}
                connecting={connecting}
                cwd={session?.cwd ?? workspace}
                dirty={project?.dirty ?? false}
                displayName={displayName}
                onSuggestion={(prompt) => void send(prompt)}
                onBrowseWorkspace={() => void openWorkspace()}
              />
            }
          />

          {banner ? (
            <div className={`banner banner-${banner.tone}`}>
              <span>{banner.text}</span>
              <button type="button" className="link-button" onClick={() => setBanner(null)}>
                Dismiss
              </button>
            </div>
          ) : null}

          <PermissionQueue
            requests={permissions}
            workspace={session?.cwd ?? workspace}
            autoApprove={autoApprove}
            onDecide={(requestId, decision) => void decidePermission(requestId, decision)}
            onAutoApprove={(enabled) => void changeAutoApprove(enabled)}
          />

          <Composer
            connected={connected}
            running={transcript.running}
            focusSignal={focusSignal}
            queued={queued}
            autoApprove={autoApprove}
            planMode={planMode}
            planModeSupported={planModeSupported}
            planBusy={!connected || sessionBusy}
            onPlanModeChange={(enabled) => void changePlanMode(enabled)}
            sidecarVersion={sidecarVersion}
            target={runtime?.target ?? ""}
            workspace={session?.cwd ?? workspace}
            draftKey={tabId}
            active={active}
            onSend={(text, attachments) => send(text, attachments)}
            onSteer={(text, attachments) => steer(text, attachments)}
            onFollowUp={(text, attachments) => queueFollowUp(text, attachments)}
            onStop={() => void stop()}
            onOpenDetails={() => setDetailsOpen(true)}
            onNewSession={() => void startNewSession()}
            onOpenSettings={openSettings}
            onCycleTheme={cycleTheme}
            onCompact={() => setCompactOpen(true)}
            onTree={() => setTreeOpen(true)}
            onUsage={() => setUsageOpen(true)}
            onClone={() => void cloneCurrentSession()}
            onFork={() => void forkBranch(null)}
          />
            </main>
          </EditorTabs>
        }
        panes={{
          changes: (
            <ChangesPane
              workspace={session?.cwd ?? workspace}
              refreshKey={gitEpoch}
              onClose={() => setPaneVisible("changes", false)}
              onSendReview={sendReview}
            />
          ),
          files: (
            <FilesPane
              workspace={session?.cwd ?? workspace}
              onClose={() => setPaneVisible("files", false)}
            />
          ),
          terminal: (
            <Suspense
              fallback={
                <PaneFrame
                  title="Terminal"
                  icon="terminal"
                  onClose={() => setPaneVisible("terminal", false)}
                  bodyClassName="pane-body-flush"
                >
                  <p className="file-note">Loading terminal…</p>
                </PaneFrame>
              }
            >
              <TerminalPane
                key={session?.cwd ?? workspace}
                tabId={tabId}
                workspace={session?.cwd ?? workspace}
                onClose={() => setPaneVisible("terminal", false)}
              />
            </Suspense>
          ),
          inspector: (
            <DetailsPanel
              session={session}
              state={state}
              connected={connected}
              running={transcript.running}
              stderr={stderr}
              autoApprove={autoApprove}
              auth={auth}
              runtime={runtime}
              lastLatencyMs={lastLatencyMs}
              subagents={subagents}
              subagentEnabled={subagentEnabled}
              onAutoApproveChange={(enabled) => void changeAutoApprove(enabled)}
              onSubagentMode={(mode) => void changeSubagentMode(mode)}
              onSubagentParallel={(limit) => void changeSubagentParallel(limit)}
              onOpenSubagentSession={(id) => void openChildSession(id)}
              onStopSubagent={(callId) => void stopSubagent(callId)}
              busy={sessionBusy}
              idleMinutes={idleMinutes}
              onIdleMinutesChange={setIdleMinutes}
              onOpenTree={() => setTreeOpen(true)}
              onOpenUsage={() => setUsageOpen(true)}
              onCompact={() => setCompactOpen(true)}
              onClone={() => void cloneCurrentSession()}
              onFork={() => void forkBranch(null)}
              onOpenSettings={openSettings}
              onClearStderr={() => setStderr([])}
              onClose={() => setDetailsOpen(false)}
            />
          ),
        }}
      />

      <CommandPalette
        open={paletteOpen}
        commands={commands}
        onClose={() => setPaletteOpen(false)}
      />

      <SettingsDialog
        open={settingsOpen && !onboardingOpen}
        config={settingsConfig}
        catalog={settingsCatalog}
        auth={auth}
        binary={binary}
        extensions={extensions}
        themes={themes}
        themeName={themeName}
        busy={transcript.running || permissions.length > 0}
        restartRequired={restartRequired}
        notice={settingsNotice}
        subagents={subagents}
        subagentsEnabled={subagentEnabled}
        subagentParallel={subagentParallel}
        onThemeChange={setThemeName}
        onApply={(key, value) => applyConfig(key, value)}
        modelScope={modelScope}
        paneRequest={settingsPaneRequest}
        onSaveModel={(selection) => saveModelSelection(selection)}
        onSaveKey={(provider, key, verify) => void saveKey(provider, key, verify)}
        onLogout={(provider) => void logout(provider)}
        onRefresh={loadSettingsData}
        onOpenConfig={openConfig}
        onRestart={() => void restartSession()}
        onSubagentsToggle={toggleSubagents}
        onSubagentParallel={changeSubagentParallelPreference}
        onClose={() => setSettingsOpen(false)}
      />

      <OnboardingDialog
        open={onboardingOpen}
        binary={binary}
        config={settingsConfig}
        catalog={settingsCatalog}
        auth={auth}
        connected={connected}
        connecting={connecting}
        busy={transcript.running || permissions.length > 0}
        workspace={workspace}
        notice={settingsNotice}
        restartRequired={restartRequired}
        onWorkspaceChange={setWorkspace}
        onConnect={() => void connect()}
        onSaveKey={(provider, key, verify) => void saveKey(provider, key, verify)}
        onLogout={(provider) => void logout(provider)}
        onApply={(key, value) => applyConfig(key, value)}
        modelScope={modelScope}
        onSaveModel={(selection) => saveModelSelection(selection)}
        onRefresh={loadSettingsData}
        onOpenConfig={openConfig}
        onFinish={finishOnboarding}
        onSkip={finishOnboarding}
      />

      <SessionTreeDialog
        open={treeOpen}
        entries={entries}
        busy={sessionBusy}
        onClose={() => setTreeOpen(false)}
        onSwitch={(entryId) => void switchBranch(entryId)}
        onFork={(entryId) => void forkBranch(entryId)}
      />

      <UsageDialog
        open={usageOpen}
        stats={stats}
        messages={transcript.entries.map((entry) => entry.message)}
        sessionId={session?.sessionId ?? null}
        onClose={() => setUsageOpen(false)}
        onExport={() => void exportUsageCsv()}
      />

      <CompactionDialog
        open={compactOpen}
        busy={compactBusy}
        onClose={() => setCompactOpen(false)}
        onCompact={(instructions) => void compactSession(instructions)}
      />
      {printing ? (
        <ExportDocument
          entries={transcript.entries}
          meta={{
            sessionId: session?.sessionId ?? null,
            workspace: session?.cwd ?? workspace,
          }}
        />
      ) : null}
    </div>
  );
}

function useSystemDark(): boolean {
  const query = "(prefers-color-scheme: dark)";
  const [dark, setDark] = useState(() => window.matchMedia(query).matches);

  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = (event: MediaQueryListEvent) => setDark(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  return dark;
}
