import { useCallback, useEffect, useRef, useState } from "react";
import { listWorkspaceDir, type WorkspaceEntry } from "../../lib/ipc";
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

  const showIgnoredRef = useRef(false);
  showIgnoredRef.current = showIgnored;
  const directoriesRef = useRef(directories);
  directoriesRef.current = directories;
  const persistedWorkspace = useRef<string | null>(null);

  const loadDir = useCallback(
    async (path: string) => {
      const target = workspace;
      const ignored = showIgnoredRef.current;
      setLoadingDirs((current) => ({ ...current, [path]: true }));
      setDirErrors((current) => {
        const next = { ...current };
        delete next[path];
        return next;
      });
      try {
        const entries = await listWorkspaceDir(target, path, ignored);
        if (workspaceRef.current !== target) {
          return;
        }
        setDirectories((current) => ({ ...current, [path]: entries }));
      } catch (error) {
        if (workspaceRef.current !== target) {
          return;
        }
        setDirErrors((current) => ({ ...current, [path]: errorMessage(error) }));
      } finally {
        if (workspaceRef.current === target) {
          setLoadingDirs((current) => ({ ...current, [path]: false }));
        }
      }
    },
    [workspace],
  );

  useEffect(() => {
    const session = loadFilesSession(workspace);
    const expandedPaths = session?.expanded ?? [];
    setDirectories({});
    setLoadingDirs({});
    setDirErrors({});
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

  const refresh = useCallback(() => {
    const paths = ["", ...Object.keys(expanded).filter((path) => expanded[path])];
    for (const path of paths) {
      void loadDir(path);
    }
  }, [expanded, loadDir]);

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
        void loadDir(parent);
      }
    };
    window.addEventListener("codie-file-changed", onChanged);
    return () => window.removeEventListener("codie-file-changed", onChanged);
  }, [loadDir]);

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
    const paths = ["", ...Object.keys(expanded).filter((path) => expanded[path])];
    for (const path of paths) {
      void loadDir(path);
    }
  }, [expanded, loadDir]);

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
            />
          </div>
        </div>
      </div>
    </PaneFrame>
  );
}
