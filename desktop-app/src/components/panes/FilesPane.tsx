import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  listWorkspaceDir,
  openInEditor,
  revealPath,
  type WorkspaceEntry,
} from "../../lib/ipc";
import { copyText } from "../../lib/clipboard";
import { useEditorStatus } from "../../lib/editor";
import { baseName, loadFilesSession, saveFilesSession } from "../../lib/files";
import { Icon } from "../icons";
import { PaneFrame } from "./PaneFrame";

interface FilesPaneProps {
  workspace: string;
  onClose: () => void;
}

interface TreeLevelProps {
  path: string;
  depth: number;
  directories: Record<string, WorkspaceEntry[]>;
  loading: Record<string, boolean>;
  errors: Record<string, string>;
  expanded: Record<string, boolean>;
  onToggleDir: (entry: WorkspaceEntry) => void;
  onOpenFile: (entry: WorkspaceEntry) => void;
  onContextMenu: (entry: WorkspaceEntry, event: ReactMouseEvent<HTMLButtonElement>) => void;
}

interface FileMenuState {
  entry: WorkspaceEntry;
  x: number;
  y: number;
}

const REFRESH_INTERVAL_MS = 2500;

function sameEntries(left: WorkspaceEntry[], right: WorkspaceEntry[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((entry, index) => {
    const other = right[index];
    return (
      entry.path === other.path &&
      entry.kind === other.kind &&
      entry.name === other.name &&
      entry.size === other.size
    );
  });
}

function revealLabel(): string {
  const platform =
    typeof navigator === "undefined" ? "" : `${navigator.platform} ${navigator.userAgent}`;
  if (/Mac/i.test(platform)) {
    return "Reveal in Finder";
  }
  if (/Win/i.test(platform)) {
    return "Show in Explorer";
  }
  return "Open Containing Folder";
}

function TreeLevel({
  path,
  depth,
  directories,
  loading,
  errors,
  expanded,
  onToggleDir,
  onOpenFile,
  onContextMenu,
}: TreeLevelProps) {
  const indent = 6 + depth * 13;
  if (loading[path]) {
    return (
      <p className="file-note" style={{ paddingLeft: indent }}>
        Loading…
      </p>
    );
  }
  if (errors[path]) {
    return (
      <p className="file-note is-error" style={{ paddingLeft: indent }}>
        {errors[path]}
      </p>
    );
  }
  const entries = directories[path];
  if (!entries) {
    return null;
  }
  if (entries.length === 0) {
    return (
      <p className="file-note" style={{ paddingLeft: indent }}>
        Empty
      </p>
    );
  }
  return (
    <>
      {entries.map((entry) => {
        const directory = entry.kind === "dir";
        const open = Boolean(expanded[entry.path]);
        return (
          <div key={entry.path} role="none">
            <button
              type="button"
              role="treeitem"
              aria-expanded={directory ? open : undefined}
              aria-selected={false}
              className={`file-row${directory ? " is-dir" : ""}`}
              style={{ paddingLeft: indent }}
              title={entry.path}
              onClick={() => (directory ? onToggleDir(entry) : onOpenFile(entry))}
              onContextMenu={(event) => {
                event.preventDefault();
                onContextMenu(entry, event);
              }}
            >
              <span className="file-row-caret">
                {directory ? (
                  <Icon name={open ? "chevron-down" : "chevron-right"} size={11} />
                ) : null}
              </span>
              <Icon name={directory ? "folder" : "file"} size={13} />
              <span className="file-row-name">{entry.name}</span>
            </button>
            {directory && open ? (
              <TreeLevel
                path={entry.path}
                depth={depth + 1}
                directories={directories}
                loading={loading}
                errors={errors}
                expanded={expanded}
                onToggleDir={onToggleDir}
                onOpenFile={onOpenFile}
                onContextMenu={onContextMenu}
              />
            ) : null}
          </div>
        );
      })}
    </>
  );
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Workspace file tree. Files open as tabs in the main-area editor. */
export function FilesPane({ workspace, onClose }: FilesPaneProps) {
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;

  const [directories, setDirectories] = useState<Record<string, WorkspaceEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showIgnored, setShowIgnored] = useState(false);
  const [menu, setMenu] = useState<FileMenuState | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const inflightRef = useRef<Set<string>>(new Set());

  const showIgnoredRef = useRef(false);
  showIgnoredRef.current = showIgnored;
  const directoriesRef = useRef(directories);
  directoriesRef.current = directories;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const persistedWorkspace = useRef<string | null>(null);
  const editorStatus = useEditorStatus();

  const loadDir = useCallback(
    async (path: string, background = false) => {
      const target = workspace;
      const ignored = showIgnoredRef.current;
      const requestKey = `${target}\u0000${path}\u0000${ignored ? "1" : "0"}`;
      if (inflightRef.current.has(requestKey)) {
        return;
      }
      inflightRef.current.add(requestKey);
      if (!background) {
        setLoadingDirs((current) => ({ ...current, [path]: true }));
      }
      setDirErrors((current) => {
        if (!(path in current)) {
          return current;
        }
        const next = { ...current };
        delete next[path];
        return next;
      });
      try {
        const entries = await listWorkspaceDir(target, path, ignored);
        if (workspaceRef.current !== target) {
          return;
        }
        setDirectories((current) => {
          const previous = current[path];
          if (previous && sameEntries(previous, entries)) {
            return current;
          }
          return { ...current, [path]: entries };
        });
      } catch (error) {
        if (workspaceRef.current !== target) {
          return;
        }
        setDirErrors((current) => ({ ...current, [path]: errorMessage(error) }));
      } finally {
        inflightRef.current.delete(requestKey);
        if (workspaceRef.current === target) {
          setLoadingDirs((current) => {
            if (!current[path]) {
              return current;
            }
            const next = { ...current };
            delete next[path];
            return next;
          });
        }
      }
    },
    [workspace],
  );

  useEffect(() => {
    inflightRef.current.clear();
    const session = loadFilesSession(workspace);
    const expandedPaths = session?.expanded ?? [];
    setDirectories({});
    setLoadingDirs({});
    setDirErrors({});
    setMenu(null);
    setActionError(null);
    setExpanded(Object.fromEntries(expandedPaths.map((path) => [path, true])));
    const ignored = session?.showIgnored ?? false;
    setShowIgnored(ignored);
    showIgnoredRef.current = ignored;
    void loadDir("");
    for (const path of expandedPaths) {
      void loadDir(path);
    }
  }, [workspace, loadDir]);

  useEffect(() => {
    if (persistedWorkspace.current !== workspace) {
      persistedWorkspace.current = workspace;
      return;
    }
    saveFilesSession(workspace, {
      expanded: Object.keys(expanded).filter((path) => expanded[path]),
      showIgnored,
    });
  }, [workspace, expanded, showIgnored]);

  const refreshAll = useCallback(
    (background = true) => {
      const paths = new Set<string>(["", ...Object.keys(directoriesRef.current)]);
      for (const [path, open] of Object.entries(expandedRef.current)) {
        if (open) {
          paths.add(path);
        }
      }
      for (const path of paths) {
        void loadDir(path, background);
      }
    },
    [loadDir],
  );

  const refresh = useCallback(() => {
    refreshAll(true);
  }, [refreshAll]);

  // Reload the folder the agent just wrote to, so the tree shows new files.
  useEffect(() => {
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string; workspace?: string }>).detail;
      if (!detail?.path) {
        return;
      }
      if (detail.workspace && detail.workspace !== workspaceRef.current) {
        return;
      }
      const path = detail.path;
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (parent === "" || directoriesRef.current[parent]) {
        void loadDir(parent, true);
      }
    };
    window.addEventListener("codie-file-changed", onChanged);
    return () => window.removeEventListener("codie-file-changed", onChanged);
  }, [loadDir]);

  // A broader refresh after an agent run covers shell/MCP changes as well.
  useEffect(() => {
    const onFilesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ workspace?: string }>).detail;
      if (detail?.workspace && detail.workspace !== workspaceRef.current) {
        return;
      }
      refreshAll(true);
    };
    window.addEventListener("codie-files-changed", onFilesChanged);
    return () => window.removeEventListener("codie-files-changed", onFilesChanged);
  }, [refreshAll]);

  // Catch changes made outside the app (VS Code, Finder, terminal) with focus
  // refreshes plus a lightweight poll while the pane is visible.
  useEffect(() => {
    const onFocus = () => refreshAll(true);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        refreshAll(true);
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        refreshAll(true);
      }
    }, REFRESH_INTERVAL_MS);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(timer);
    };
  }, [refreshAll]);

  useEffect(() => {
    if (!menu) {
      return;
    }
    const close = () => setMenu(null);
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) {
        return;
      }
      setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  const toggleDir = useCallback(
    (entry: WorkspaceEntry) => {
      const open = !expanded[entry.path];
      setExpanded((current) => ({ ...current, [entry.path]: open }));
      if (open && !directories[entry.path]) {
        void loadDir(entry.path);
      }
    },
    [directories, expanded, loadDir],
  );

  const toggleIgnored = useCallback(() => {
    const next = !showIgnoredRef.current;
    showIgnoredRef.current = next;
    setShowIgnored(next);
    refreshAll(true);
  }, [refreshAll]);

  const openFile = useCallback(
    (entry: WorkspaceEntry) => {
      window.dispatchEvent(
        new CustomEvent("codie-open-file", {
          detail: { workspace, path: entry.path },
        }),
      );
    },
    [workspace],
  );

  const openContextMenu = useCallback(
    (entry: WorkspaceEntry, event: ReactMouseEvent<HTMLButtonElement>) => {
      const width = 210;
      const height = 180;
      const x = Math.min(event.clientX, Math.max(8, window.innerWidth - width - 8));
      const y = Math.min(event.clientY, Math.max(8, window.innerHeight - height - 8));
      setActionError(null);
      setMenu({ entry, x, y });
    },
    [],
  );

  const runAction = useCallback(async (action: () => Promise<void> | void) => {
    setMenu(null);
    setActionError(null);
    try {
      await action();
    } catch (error) {
      setActionError(errorMessage(error));
    }
  }, []);

  return (
    <PaneFrame
      title="Files"
      icon="folder"
      onClose={onClose}
      bodyClassName="pane-body-flush"
      actions={
        <>
          <button
            type="button"
            className="icon-button plain pane-action"
            title={showIgnored ? "Hide ignored files" : "Show ignored files"}
            aria-label={showIgnored ? "Hide ignored files" : "Show ignored files"}
            aria-pressed={showIgnored}
            onClick={toggleIgnored}
          >
            <Icon name={showIgnored ? "eye-off" : "eye"} size={13} />
          </button>
          <button
            type="button"
            className="icon-button plain pane-action"
            title="Refresh files"
            aria-label="Refresh files"
            onClick={refresh}
          >
            <Icon name="refresh" size={13} />
          </button>
        </>
      }
    >
      <div className="files-shell">
        <div className="file-tree" role="tree" aria-label="Workspace files">
          <div className="file-tree-head" title={workspace}>
            <Icon name="folder" size={13} />
            <span>{baseName(workspace)}</span>
            <span className="file-tree-hint">opens in editor</span>
          </div>
          {actionError ? (
            <p className="file-note is-error file-action-error" role="alert">
              {actionError}
            </p>
          ) : null}
          <div className="file-tree-scroll">
            <TreeLevel
              path=""
              depth={0}
              directories={directories}
              loading={loadingDirs}
              errors={dirErrors}
              expanded={expanded}
              onToggleDir={toggleDir}
              onOpenFile={openFile}
              onContextMenu={openContextMenu}
            />
          </div>
        </div>
      </div>
      {menu
        ? createPortal(
            <div
              ref={menuRef}
              className="session-menu file-menu"
              role="menu"
              style={{ left: menu.x, top: menu.y }}
            >
              {menu.entry.kind === "file" ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenu(null);
                    openFile(menu.entry);
                  }}
                >
                  <Icon name="file" size={13} />
                  Open
                </button>
              ) : null}
              {editorStatus?.vscode ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() =>
                    void runAction(async () => {
                      await openInEditor(workspace, menu.entry.path);
                    })
                  }
                >
                  <Icon name="external" size={13} />
                  Open in VS Code
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                onClick={() =>
                  void runAction(async () => {
                    await revealPath(workspace, menu.entry.path);
                  })
                }
              >
                <Icon name="folder" size={13} />
                {revealLabel()}
              </button>
              <div className="session-menu-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() =>
                  void runAction(async () => {
                    await copyText(menu.entry.path);
                  })
                }
              >
                <Icon name="file" size={13} />
                Copy Path
              </button>
            </div>,
            document.body,
          )
        : null}
    </PaneFrame>
  );
}
