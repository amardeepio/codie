import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listBranches, type BranchInfo, type ProjectInfo, type SessionInfo } from "../lib/ipc";
import type { PaneId, PaneVisibility } from "../lib/layout";
import { Icon } from "./icons";

const PANE_OPTIONS: { id: PaneId; label: string; shortcut: string }[] = [
  { id: "changes", label: "Changes", shortcut: "⌘⇧G" },
  { id: "files", label: "Files", shortcut: "⌘⇧E" },
  { id: "terminal", label: "Terminal", shortcut: "⌃`" },
  { id: "inspector", label: "Inspector", shortcut: "⌘I" },
];

interface TopBarProps {
  workspace: string;
  connected: boolean;
  connecting: boolean;
  session: SessionInfo | null;
  project: ProjectInfo | null;
  running: boolean;
  modelLabel: string;
  appVersion: string;
  displayName: string;
  detailsOpen: boolean;
  recents: string[];
  panes: PaneVisibility;
  onSwitchWorkspace: (path: string) => void;
  onBrowseWorkspace: () => void;
  onSwitchBranch: (branch: string) => Promise<void>;
  onCreateBranch: (branch: string) => Promise<void>;
  onTogglePane: (pane: PaneId) => void;
  onResetPanes: () => void;
  onOpenSettings: () => void;
  onOpenModelSettings: () => void;
  onToggleDetails: () => void;
  onOpenPalette: () => void;
  canExport: boolean;
  onExportMarkdown: () => void;
  onExportPdf: () => void;
}

export function TopBar({
  workspace,
  connected,
  connecting,
  session,
  project,
  running,
  modelLabel,
  appVersion,
  displayName,
  detailsOpen,
  recents,
  panes,
  onSwitchWorkspace,
  onBrowseWorkspace,
  onSwitchBranch,
  onCreateBranch,
  onTogglePane,
  onResetPanes,
  onOpenSettings,
  onOpenModelSettings,
  onToggleDetails,
  onOpenPalette,
  canExport,
  onExportMarkdown,
  onExportPdf,
}: TopBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const branchRef = useRef<HTMLDivElement>(null);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchError, setBranchError] = useState("");
  const [branchFilter, setBranchFilter] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [branchBusy, setBranchBusy] = useState(false);
  const [panesOpen, setPanesOpen] = useState(false);
  const panesRef = useRef<HTMLDivElement>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const exportRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen && !branchMenuOpen && !panesOpen && !exportOpen) {
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
      if (!branchRef.current?.contains(event.target as Node)) {
        setBranchMenuOpen(false);
      }
      if (!panesRef.current?.contains(event.target as Node)) {
        setPanesOpen(false);
      }
      if (!exportRef.current?.contains(event.target as Node)) {
        setExportOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        setBranchMenuOpen(false);
        setPanesOpen(false);
        setExportOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [branchMenuOpen, exportOpen, menuOpen, panesOpen]);

  const current = session?.cwd ?? workspace;  const folder = current ? baseName(current) : "workspace";
  const projectName = project?.root ? baseName(project.root) : folder;
  const showRoot = projectName !== folder;
  const status = running
    ? "Working"
    : connected
      ? "Ready"
      : connecting
        ? "Connecting"
        : "Offline";
  const version = appVersion ? `v${appVersion.replace(/^codie\s+/i, "").replace(/^v/i, "")}` : "";
  const workspaces = dedupe([current, ...recents].filter(Boolean));

  const loadBranches = useCallback(async () => {
    if (!current) {
      setBranches([]);
      return;
    }
    setBranchesLoading(true);
    setBranchError("");
    try {
      setBranches(await listBranches(current));
    } catch (error) {
      setBranchError(errorMessage(error));
    } finally {
      setBranchesLoading(false);
    }
  }, [current]);

  useEffect(() => {
    setBranchMenuOpen(false);
  }, [current]);

  useEffect(() => {
    if (!project?.root) {
      setBranchMenuOpen(false);
    }
  }, [project?.root]);

  const toggleBranchMenu = () => {
    if (branchMenuOpen) {
      setBranchMenuOpen(false);
      return;
    }
    setMenuOpen(false);
    setBranchMenuOpen(false);
    setPanesOpen(false);
    setExportOpen(false);
    setBranchMenuOpen(true);
    setBranchFilter("");
    setNewBranch("");
    setBranchError("");
    void loadBranches();
  };

  const runBranchAction = async (action: () => Promise<void>) => {
    if (branchBusy) {
      return;
    }
    setBranchBusy(true);
    setBranchError("");
    try {
      await action();
      await loadBranches();
    } catch (error) {
      setBranchError(errorMessage(error));
    } finally {
      setBranchBusy(false);
    }
  };

  const selectBranch = (branch: BranchInfo) => {
    if (branch.current || branchBusy) {
      return;
    }
    void runBranchAction(async () => {
      await onSwitchBranch(branch.name);
      setBranchMenuOpen(false);
    });
  };

  const submitNewBranch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = newBranch.trim();
    if (!name || branchBusy) {
      return;
    }
    void runBranchAction(async () => {
      await onCreateBranch(name);
      setNewBranch("");
      setBranchMenuOpen(false);
    });
  };

  const needle = branchFilter.trim().toLowerCase();
  const visibleBranches = useMemo(
    () =>
      needle
        ? branches.filter((branch) => branch.name.toLowerCase().includes(needle))
        : branches,
    [branches, needle],
  );

  const startDrag = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input, select, textarea, kbd, [role='menu']")) {
      return;
    }
    event.preventDefault();
    void getCurrentWindow().startDragging().catch(() => undefined);
  };

  return (
    <header className="topbar" onMouseDown={startDrag}>
      <div className="topbar-left">
        <div className="traffic-space" aria-hidden="true" />
        <div className="brand">
          <span className="brand-name">Codie</span>
          {version ? <span className="brand-version">{version}</span> : null}
        </div>
      </div>

      <div className="topbar-center">
        <div className="workspace-menu" ref={menuRef}>
          <button
            type="button"
            className={`workspace-crumb${menuOpen ? " is-open" : ""}`}
            title={current || "Choose a workspace"}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => {
              setBranchMenuOpen(false);
              setPanesOpen(false);
              setExportOpen(false);
              setMenuOpen((open) => !open);
            }}
          >
            <Icon name="folder" size={15} />
            <span className="crumb-muted">{projectName}</span>
            {showRoot ? (
              <>
                <Icon name="chevron-right" size={12} className="crumb-sep" />
                <span className="crumb-current">{folder}</span>
              </>
            ) : null}
            <Icon name="chevron-down" size={13} className="crumb-caret" />
          </button>
          {menuOpen ? (
            <div className="workspace-popover" role="menu">
              <p className="popover-label">Workspaces</p>
              {workspaces.map((path) => (
                <button
                  key={path}
                  type="button"
                  role="menuitem"
                  className={`popover-item${path === current ? " is-current" : ""}`}
                  onClick={() => {
                    setMenuOpen(false);
                    if (path !== current) {
                      onSwitchWorkspace(path);
                    }
                  }}
                >
                  <Icon name="folder" size={14} />
                  <span className="popover-name">{baseName(path)}</span>
                  <span className="popover-path">{path}</span>
                </button>
              ))}
              <button
                type="button"
                role="menuitem"
                className="popover-item popover-action"
                onClick={() => {
                  setMenuOpen(false);
                  onBrowseWorkspace();
                }}
              >
                <Icon name="plus" size={14} />
                <span className="popover-name">Open workspace…</span>
                <kbd>⌘O</kbd>
              </button>
            </div>
          ) : null}
        </div>

        {project?.root ? (
          <div className="branch-menu" ref={branchRef}>
            <button
              type="button"
              className={`branch-chip${branchMenuOpen ? " is-open" : ""}`}
              title={`${project.root}${project.dirty ? " · uncommitted changes" : ""}`}
              aria-haspopup="menu"
              aria-expanded={branchMenuOpen}
              onClick={toggleBranchMenu}
            >
              <Icon name="branch" size={13} />
              <span className="branch-name">{project.branch ?? "detached"}</span>
              {project.dirty ? (
                <span className="branch-dirty" aria-label="uncommitted changes" />
              ) : null}
              <Icon name="chevron-down" size={11} className="branch-caret" />
            </button>
            {branchMenuOpen ? (
              <div className="branch-popover" role="menu">
                <p className="popover-label">Local branches</p>
                {branches.length > 7 ? (
                  <input
                    className="branch-filter"
                    value={branchFilter}
                    placeholder="Filter branches…"
                    aria-label="Filter branches"
                    autoFocus
                    onChange={(event) => setBranchFilter(event.target.value)}
                  />
                ) : null}
                <div className="branch-list">
                  {branchesLoading ? (
                    <p className="branch-empty">Loading branches…</p>
                  ) : visibleBranches.length === 0 ? (
                    <p className="branch-empty">
                      {branches.length === 0 ? "No local branches yet" : "No matching branches"}
                    </p>
                  ) : (
                    visibleBranches.map((branch) => (
                      <button
                        key={branch.name}
                        type="button"
                        role="menuitemradio"
                        aria-checked={branch.current}
                        className={`popover-item${branch.current ? " is-current" : ""}`}
                        disabled={branchBusy}
                        onClick={() => selectBranch(branch)}
                      >
                        <span className="branch-check">
                          {branch.current ? <Icon name="check" size={12} /> : null}
                        </span>
                        <span className="popover-name">{branch.name}</span>
                      </button>
                    ))
                  )}
                </div>
                <form className="branch-create" onSubmit={submitNewBranch}>
                  <Icon name="plus" size={13} />
                  <input
                    value={newBranch}
                    placeholder="New branch from HEAD…"
                    aria-label="New branch name"
                    spellCheck={false}
                    disabled={branchBusy}
                    onChange={(event) => setNewBranch(event.target.value)}
                  />
                  <button type="submit" disabled={branchBusy || !newBranch.trim()}>
                    Create
                  </button>
                </form>
                {branchError ? (
                  <p className="branch-error" role="alert">
                    {branchError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <button type="button" className="quick-open" onClick={onOpenPalette}>
          <Icon name="search" size={14} />
          <span>Quick Open...</span>
          <kbd>⌘K</kbd>
        </button>
      </div>

      <div className="topbar-right">
        <div className="panes-menu" ref={exportRef}>
          <button
            type="button"
            className={`panes-button${exportOpen ? " is-open" : ""}`}
            title="Export this chat"
            aria-haspopup="menu"
            aria-expanded={exportOpen}
            onClick={() => {
              setMenuOpen(false);
              setBranchMenuOpen(false);
              setPanesOpen(false);
              setExportOpen((open) => !open);
            }}
          >
            <Icon name="download" size={14} />
            <span>Export</span>
            <Icon name="chevron-down" size={11} className="panes-caret" />
          </button>
          {exportOpen ? (
            <div className="panes-popover export-popover" role="menu">
              <p className="popover-label">Export chat</p>
              <button
                type="button"
                role="menuitem"
                className="popover-item"
                disabled={!canExport}
                onClick={() => {
                  setExportOpen(false);
                  onExportMarkdown();
                }}
              >
                <Icon name="file" size={14} />
                <span className="popover-name">Markdown (.md)</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="popover-item"
                disabled={!canExport}
                onClick={() => {
                  setExportOpen(false);
                  onExportPdf();
                }}
              >
                <Icon name="download" size={14} />
                <span className="popover-name">PDF…</span>
              </button>
            </div>
          ) : null}
        </div>
        <div className="panes-menu" ref={panesRef}>
          <button
            type="button"
            className={`panes-button${panesOpen ? " is-open" : ""}`}
            title="Add or remove workspace panes"
            aria-haspopup="menu"
            aria-expanded={panesOpen}
            onClick={() => {
              setMenuOpen(false);
              setBranchMenuOpen(false);
              setExportOpen(false);
              setPanesOpen((open) => !open);
            }}
          >
            <Icon name="layout" size={14} />
            <span>Panes</span>
            <Icon name="chevron-down" size={11} className="panes-caret" />
          </button>
          {panesOpen ? (
            <div className="panes-popover" role="menu">
              <p className="popover-label">Workspace panes</p>
              {PANE_OPTIONS.map((pane) => (
                <button
                  key={pane.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={panes[pane.id]}
                  className={`popover-item${panes[pane.id] ? " is-current" : ""}`}
                  onClick={() => onTogglePane(pane.id)}
                >
                  <span className="pane-check">
                    {panes[pane.id] ? <Icon name="check" size={12} /> : null}
                  </span>
                  <span className="popover-name">{pane.label}</span>
                  <kbd>{pane.shortcut}</kbd>
                </button>
              ))}
              <button
                type="button"
                role="menuitem"
                className="popover-item popover-action"
                onClick={() => {
                  onResetPanes();
                  setPanesOpen(false);
                }}
              >
                <Icon name="refresh" size={13} />
                <span className="popover-name">Reset layout</span>
              </button>
            </div>
          ) : null}
        </div>
        <button type="button" className="model-chip" onClick={onOpenModelSettings} title="Model settings">
          <span className="model-spark">
            <Icon name="spark" size={12} />
          </span>
          <span className="model-name">{modelLabel}</span>
          <Icon name="chevron-down" size={12} className="model-caret" />
        </button>
        <span className={`ready-pill${connected ? " is-ready" : ""}`}>
          <span className={`ready-dot${running ? " is-working" : ""}`} />
          {status}
        </span>
        <button
          type="button"
          className={`icon-button inspector-toggle${detailsOpen ? " is-active" : ""}`}
          title="Toggle inspector (⌘I)"
          aria-label="Toggle inspector"
          aria-pressed={detailsOpen}
          onClick={onToggleDetails}
        >
          <Icon name="sliders" size={15} />
        </button>
        <button
          type="button"
          className="avatar-button"
          title={`${displayName} · Settings`}
          aria-label="Open settings"
          onClick={onOpenSettings}
        >
          {initials(displayName)}
        </button>
      </div>
    </header>
  );
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return "C";
  }
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}
