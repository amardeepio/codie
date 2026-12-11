import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { TabBar, type TabItem } from "./components/TabBar";
import { closeWindow, fetchWorkspaceDefaults, stopTab } from "./lib/ipc";
import { loadRecentWorkspaces } from "./lib/workspaces";
import { SessionPane, type PaneSnapshot } from "./features/session/SessionPane";

const TABS_VERSION = 1;
const MAX_TABS = 8;

interface StoredTab {
  id: string;
  workspace: string;
  resume: string | null;
}

interface TabState extends StoredTab {
  mounted: boolean;
  running: boolean;
  pending: number;
  dirty: number;
  sessionId: string | null;
}

interface StoredTabs {
  version: number;
  active: string;
  tabs: StoredTab[];
}

function storageKey(label: string): string {
  return `codie.tabs.v${TABS_VERSION}.${label}`;
}

function loadStoredTabs(label: string): StoredTabs | null {
  try {
    const raw = localStorage.getItem(storageKey(label));
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as StoredTabs;
    if (parsed.version !== TABS_VERSION || !Array.isArray(parsed.tabs)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function newTabId(): string {
  return `tab-${crypto.randomUUID().slice(0, 8)}`;
}

export default function App() {
  const windowLabel = getCurrentWindow().label;
  const stored = useMemo(() => loadStoredTabs(windowLabel), [windowLabel]);
  const queryWorkspace = useMemo(
    () => new URLSearchParams(window.location.search).get("workspace")?.trim() ?? "",
    [],
  );
  const [tabs, setTabs] = useState<TabState[]>([]);
  const [activeId, setActiveId] = useState("");
  const [ready, setReady] = useState(false);
  const [confirmClose, setConfirmClose] = useState<string | null>(null);
  const [defaultWorkspace, setDefaultWorkspace] = useState("");
  const activeRef = useRef("");
  const tabsRef = useRef<TabState[]>([]);
  activeRef.current = activeId;
  tabsRef.current = tabs;

  useEffect(() => {
    let cancelled = false;
    void fetchWorkspaceDefaults()
      .then((defaults) => {
        if (cancelled) {
          return;
        }
        setDefaultWorkspace(defaults.cwd);
        const restored = stored?.tabs.filter((tab) => tab.workspace.trim()) ?? [];
        const initial: StoredTab[] =
          queryWorkspace || restored.length === 0
            ? [{ id: newTabId(), workspace: queryWorkspace || defaults.cwd, resume: null }]
            : restored;
        const nextActive =
          (stored?.active && initial.some((tab) => tab.id === stored.active)
            ? stored.active
            : initial[0]?.id) ?? "";
        setTabs(
          initial.slice(0, MAX_TABS).map((tab) => ({
            ...tab,
            mounted: tab.id === nextActive,
            running: false,
            pending: 0,
            dirty: 0,
            sessionId: null,
          })),
        );
        setActiveId(nextActive);
        setReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          setReady(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [queryWorkspace, stored]);

  useEffect(() => {
    if (!ready) {
      return;
    }
    const payload: StoredTabs = {
      version: TABS_VERSION,
      active: activeId,
      tabs: tabs.map((tab) => ({
        id: tab.id,
        workspace: tab.workspace,
        resume: tab.sessionId ?? tab.resume,
      })),
    };
    localStorage.setItem(storageKey(windowLabel), JSON.stringify(payload));
  }, [activeId, ready, tabs, windowLabel]);

  const activate = useCallback((id: string) => {
    setActiveId(id);
    setTabs((current) =>
      current.map((tab) => (tab.id === id ? { ...tab, mounted: true } : tab)),
    );
  }, []);

  const addTab = useCallback(() => {
    const current = tabsRef.current;
    if (current.length >= MAX_TABS) {
      return;
    }
    const source = current.find((tab) => tab.id === activeRef.current);
    const workspace =
      source?.workspace.trim() ||
      loadRecentWorkspaces().find((path) => path.trim()) ||
      defaultWorkspace;
    if (!workspace) {
      return;
    }
    const id = newTabId();
    setTabs((all) => [
      ...all,
      {
        id,
        workspace,
        resume: null,
        mounted: true,
        running: false,
        pending: 0,
        dirty: 0,
        sessionId: null,
      },
    ]);
    setActiveId(id);
  }, [defaultWorkspace]);

  const closeTab = useCallback(async (id: string) => {
    const current = tabsRef.current;
    const index = current.findIndex((tab) => tab.id === id);
    if (index === -1) {
      return;
    }
    if (current.length === 1) {
      await getCurrentWindow().close();
      return;
    }
    const remaining = current.filter((tab) => tab.id !== id);
    const nextActive =
      id === activeRef.current
        ? (remaining[Math.max(0, index - 1)]?.id ?? remaining[0]?.id ?? "")
        : activeRef.current;
    localStorage.removeItem(`codie.draft.${id}`);
    setTabs(
      remaining.map((tab) => (tab.id === nextActive ? { ...tab, mounted: true } : tab)),
    );
    setActiveId(nextActive);
    try {
      await stopTab(id);
    } catch {
      // The sidecar may already be gone.
    }
  }, []);

  const onSnapshot = useCallback((tabId: string, snapshot: PaneSnapshot) => {
    setTabs((current) =>
      current.map((tab) =>
        tab.id === tabId
          ? {
              ...tab,
              workspace: snapshot.workspace || tab.workspace,
              sessionId: snapshot.persisted ? snapshot.sessionId : null,
              running: snapshot.running,
              pending: snapshot.pending,
              dirty: snapshot.dirty,
            }
          : tab,
      ),
    );
  }, []);

  // Rust holds every close request so an active run, a pending approval, or an
  // unsaved buffer cannot be discarded by closing the window.
  const closeBlockers = useMemo(() => {
    const running = tabs.some((tab) => tab.running);
    const pending = tabs.some((tab) => tab.pending > 0);
    const dirty = tabs.reduce((total, tab) => total + tab.dirty, 0);
    return { running, pending, dirty };
  }, [tabs]);

  const closeWarning = useMemo(() => {
    const parts: string[] = [];
    if (closeBlockers.running) {
      parts.push("a run is still active");
    }
    if (closeBlockers.pending) {
      parts.push("an approval is waiting for you");
    }
    if (closeBlockers.dirty > 0) {
      parts.push(
        `${closeBlockers.dirty} unsaved ${closeBlockers.dirty === 1 ? "file" : "files"} will be lost`,
      );
    }
    return parts.length === 0 ? null : parts.join(", ");
  }, [closeBlockers]);

  const closeWarningRef = useRef<string | null>(null);
  closeWarningRef.current = closeWarning;

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen("window://close-requested", () => {
      if (closeWarningRef.current === null) {
        void closeWindow().catch(() => undefined);
        return;
      }
      setConfirmClose(closeWarningRef.current);
    })
      .then((stop) => {
        if (disposed) {
          stop();
        } else {
          unlisten = stop;
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<string>("menu://action", (event) => {
      if (event.payload === "new-tab") {
        addTab();
      } else if (event.payload === "close-tab") {
        void closeTab(activeRef.current);
      } else if (event.payload === "close-window") {
        void getCurrentWindow().close();
      }
    })
      .then((stop) => {
        if (disposed) {
          stop();
        } else {
          unlisten = stop;
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [addTab, closeTab]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const modifier = event.metaKey || event.ctrlKey;
      if (!modifier || event.shiftKey || event.altKey) {
        return;
      }
      const index = Number.parseInt(event.key, 10);
      if (Number.isNaN(index) || index < 1 || index > 9) {
        return;
      }
      const target = tabsRef.current[index - 1];
      if (target) {
        event.preventDefault();
        activate(target.id);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activate]);

  const items = useMemo<TabItem[]>(
    () =>
      tabs.map((tab) => ({
        id: tab.id,
        workspace: tab.workspace,
        sessionId: tab.sessionId,
        running: tab.running,
        pending: tab.pending,
      })),
    [tabs],
  );

  if (!ready) {
    return <div className="app-shell" />;
  }

  return (
    <div className="app-shell">
      {confirmClose !== null ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setConfirmClose(null);
            }
          }}
        >
          <section
            className="session-modal"
            role="alertdialog"
            aria-modal="true"
            aria-label="Close this window?"
          >
            <header className="session-modal-head">
              <div>
                <h2>Close this window?</h2>
              </div>
            </header>
            <div className="session-modal-body">
              <p>{confirmClose.charAt(0).toUpperCase() + confirmClose.slice(1)}.</p>
            </div>
            <footer className="session-modal-foot">
              <button type="button" className="button ghost" onClick={() => setConfirmClose(null)}>
                Keep working
              </button>
              <button
                type="button"
                className="button primary"
                onClick={() => {
                  setConfirmClose(null);
                  void closeWindow().catch(() => undefined);
                }}
              >
                Close anyway
              </button>
            </footer>
          </section>
        </div>
      ) : null}
      <TabBar
        tabs={items}
        activeId={activeId}
        onSelect={activate}
        onClose={(id) => void closeTab(id)}
        onNew={addTab}
      />
      {tabs.map((tab) =>
        tab.mounted ? (
          <div key={tab.id} className="tab-pane" hidden={tab.id !== activeId}>
            <SessionPane
              tabId={tab.id}
              windowLabel={windowLabel}
              active={tab.id === activeId}
              initialWorkspace={tab.workspace}
              initialResume={tab.resume}
              onSnapshot={onSnapshot}
            />
          </div>
        ) : null,
      )}
    </div>
  );
}
