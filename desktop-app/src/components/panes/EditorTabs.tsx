import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  openExternal,
  openInEditor,
  readWorkspaceImage,
  readWorkspaceText,
  revealPath,
  workspaceFileStat,
  workspaceHeadText,
  writeWorkspaceText,
} from "../../lib/ipc";
import { useEditorStatus } from "../../lib/editor";
import { copyText } from "../../lib/clipboard";
import { getSaveCleanup } from "../../lib/editorPrefs";
import {
  buildAskPrompt,
  mentionPath,
  pathReference,
  type EditorSelection,
} from "../../lib/editorPrompts";
import {
  applyEol,
  cleanForSave,
  detectEol,
  detectIndent,
  formatBytes,
  isMarkdownPath,
  languageLabel,
  normalizeEol,
  type Eol,
  type IndentInfo,
} from "../../lib/editorText";
import { isImageName } from "../../lib/attachments";
import { baseName, loadEditorSession, saveEditorSession } from "../../lib/files";
import { buildReviewPrompt } from "../../lib/review";
import {
  clearReviewComments,
  setReviewComment,
  useReviewComments,
} from "../../lib/reviewStore";
import {
  buildFilePatch,
  lineChangeMarkers,
  type LineChangeMarker,
} from "../../lib/lineDiff";
import { DiffView } from "../../features/chat/DiffView";
import { Markdown } from "../../features/chat/Markdown";
import { Icon } from "../icons";
import { Lightbox } from "../Lightbox";
import { FileEditor } from "./FileEditor";

interface OpenFile {
  path: string;
  name: string;
  /** Images open as a preview instead of a text buffer. */
  kind: "text" | "image";
  imageUrl: string | null;
  content: string;
  saved: string;
  modifiedMs: number;
  bytes: number;
  loading: boolean;
  loaded: boolean;
  saving: boolean;
  error: string | null;
  diskChanged: boolean;
  diskChangedBy: "agent" | "disk" | null;
  eol: Eol;
  indent: IndentInfo;
}

/** A file another pane (tree, chat, tool card) asked the editor to open. */
export interface FilesOpenRequest {
  path: string;
  line?: number;
  nonce: number;
  workspace?: string;
}

interface EditorTabsProps {
  workspace: string;
  openRequest?: FilesOpenRequest | null;
  children: ReactNode;
  chatRunning?: boolean;
  /** Whether the owning app tab is the visible one. */
  appActive?: boolean;
  /** Sends the review prompt built from shared review comments. */
  onSendReview?: (text: string) => Promise<boolean>;
  /** Whether the app theme is dark, for rendered Markdown. */
  dark?: boolean;
  /** Reports how many buffers have unsaved changes, for the close guard. */
  onDirtyCountChange?: (count: number) => void;
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  return error instanceof Error ? error.message : String(error);
}

function newOpenFile(path: string, name = baseName(path)): OpenFile {
  return {
    path,
    name,
    kind: isImageName(path) ? "image" : "text",
    imageUrl: null,
    content: "",
    saved: "",
    modifiedMs: 0,
    bytes: 0,
    loading: false,
    loaded: false,
    saving: false,
    error: null,
    diskChanged: false,
    diskChangedBy: null,
    eol: "\n",
    indent: { tabs: false, width: 2 },
  };
}

/**
 * Main-area editor: a Chat tab plus one tab per open file. Chat stays mounted
 * while a file is active, so streaming and scroll state survive the switch.
 */
export function EditorTabs({
  workspace,
  openRequest,
  children,
  chatRunning = false,
  appActive = true,
  onSendReview,
  dark = true,
  onDirtyCountChange,
}: EditorTabsProps) {
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const rootRef = useRef<HTMLDivElement>(null);

  const [openFiles, setOpenFiles] = useState<OpenFile[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [showChat, setShowChat] = useState(true);
  const [cursorLine, setCursorLine] = useState(1);
  const [cursorColumn, setCursorColumn] = useState(1);
  const [selection, setSelection] = useState<EditorSelection | null>(null);
  const [copied, setCopied] = useState(false);
  const [wordWrap, setWordWrap] = useState(false);
  const [diffMode, setDiffMode] = useState<"off" | "disk" | "head">("off");
  const [previewMode, setPreviewMode] = useState<"off" | "preview" | "split">("off");
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [headText, setHeadText] = useState<string | null | undefined>(undefined);
  const [headNonce, setHeadNonce] = useState(0);
  const [changeMarkers, setChangeMarkers] = useState<LineChangeMarker[]>([]);
  const [gotoSignal, setGotoSignal] = useState<{ line: number; nonce: number } | null>(null);
  const gotoNonce = useRef(0);
  const [commentLine, setCommentLine] = useState<number | null>(null);
  const [commentText, setCommentText] = useState("");
  const [sendingReview, setSendingReview] = useState(false);
  const reviewComments = useReviewComments(workspace);
  const [history, setHistory] = useState({ canUndo: false, canRedo: false });
  const [historySignal, setHistorySignal] = useState<{
    action: "undo" | "redo";
    nonce: number;
  } | null>(null);
  const [externalError, setExternalError] = useState<string | null>(null);
  const [discarded, setDiscarded] = useState<{ path: string; nonce: number } | null>(null);
  const editorStatus = useEditorStatus();
  const historyNonce = useRef(0);

  const openFilesRef = useRef<OpenFile[]>([]);
  openFilesRef.current = openFiles;
  const persistedWorkspace = useRef<string | null>(null);

  const loadFile = useCallback(
    async (path: string) => {
      const target = workspace;
      setOpenFiles((current) =>
        current.map((file) =>
          file.path === path ? { ...file, loading: true, error: null } : file,
        ),
      );
      if (isImageName(path)) {
        try {
          const [image, stat] = await Promise.all([
            readWorkspaceImage(target, path),
            workspaceFileStat(target, path).catch(() => null),
          ]);
          if (workspaceRef.current !== target) {
            return;
          }
          setOpenFiles((current) =>
            current.map((file) =>
              file.path === path
                ? {
                    ...file,
                    kind: "image",
                    imageUrl: image.dataUrl,
                    content: "",
                    saved: "",
                    modifiedMs: stat?.modifiedMs ?? 0,
                    bytes: image.bytes,
                    loading: false,
                    loaded: true,
                    error: null,
                    diskChanged: false,
                    diskChangedBy: null,
                  }
                : file,
            ),
          );
        } catch (error) {
          if (workspaceRef.current !== target) {
            return;
          }
          setOpenFiles((current) =>
            current.map((file) =>
              file.path === path
                ? {
                    ...file,
                    kind: "image",
                    imageUrl: null,
                    loading: false,
                    loaded: true,
                    error: errorMessage(error),
                  }
                : file,
            ),
          );
        }
        return;
      }
      try {
        const text = await readWorkspaceText(target, path);
        if (workspaceRef.current !== target) {
          return;
        }
        const content = normalizeEol(text.content);
        setOpenFiles((current) =>
          current.map((file) =>
            file.path === path
              ? {
                  ...file,
                  content,
                  saved: content,
                  modifiedMs: text.modifiedMs,
                  bytes: text.bytes,
                  loading: false,
                  loaded: true,
                  error: null,
                  diskChanged: false,
                  diskChangedBy: null,
                  eol: detectEol(text.content),
                  indent: detectIndent(content),
                }
              : file,
          ),
        );
      } catch (error) {
        if (workspaceRef.current !== target) {
          return;
        }
        setOpenFiles((current) =>
          current.map((file) =>
            file.path === path
              ? { ...file, loading: false, loaded: true, error: errorMessage(error) }
              : file,
          ),
        );
      }
    },
    [workspace],
  );

  useEffect(() => {
    const session = loadEditorSession(workspace);
    const paths = session?.paths ?? [];
    const restored = paths.map((path) => newOpenFile(path));
    const active =
      session?.activePath && paths.includes(session.activePath) ? session.activePath : null;
    setOpenFiles(restored);
    openFilesRef.current = restored;
    setActivePath(active);
    setShowChat(active === null ? true : (session?.showChat ?? false));
    setWordWrap(session?.wordWrap ?? false);
    setCursorLine(1);
    setCursorColumn(1);
    setHistory({ canUndo: false, canRedo: false });
    setExternalError(null);
    if (active) {
      void loadFile(active);
    }
  }, [workspace, loadFile]);

  useEffect(() => {
    if (persistedWorkspace.current !== workspace) {
      persistedWorkspace.current = workspace;
      return;
    }
    saveEditorSession(workspace, {
      paths: openFiles.map((file) => file.path),
      activePath,
      showChat,
      wordWrap,
    });
  }, [workspace, openFiles, activePath, showChat, wordWrap]);

  const openFile = useCallback(
    (path: string) => {
      setExternalError(null);
      setActivePath(path);
      setShowChat(false);
      const existing = openFilesRef.current.find((file) => file.path === path);
      if (existing) {
        if (!existing.loaded && !existing.loading) {
          void loadFile(path);
        }
        return;
      }
      const next = [...openFilesRef.current, newOpenFile(path)];
      openFilesRef.current = next;
      setOpenFiles(next);
      void loadFile(path);
    },
    [loadFile],
  );

  const requestNonce = openRequest?.nonce ?? 0;
  useEffect(() => {
    if (!openRequest || (openRequest.workspace && openRequest.workspace !== workspace)) {
      return;
    }
    openFile(openRequest.path);
    // The request is keyed by a monotonic nonce; the path is read at that point.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestNonce, workspace]);

  const refreshBuffers = useCallback(async () => {
    const target = workspace;
    const files = openFilesRef.current;
    await Promise.all(
      files.map(async (file) => {
        if (file.loading || file.saving) {
          return;
        }
        try {
          const stat = await workspaceFileStat(target, file.path);
          if (workspaceRef.current !== target || stat.modifiedMs === file.modifiedMs) {
            return;
          }
          if (file.content === file.saved) {
            void loadFile(file.path);
          } else {
            setOpenFiles((current) =>
              current.map((candidate) =>
                candidate.path === file.path
                  ? { ...candidate, diskChanged: true, diskChangedBy: "disk" }
                  : candidate,
              ),
            );
          }
        } catch {
          // A deleted file is reported the next time the user saves.
        }
      }),
    );
  }, [loadFile, workspace]);

  useEffect(() => {
    const onFocus = () => {
      void refreshBuffers();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshBuffers]);

  const changeFile = useCallback((path: string, content: string) => {
    setOpenFiles((current) =>
      current.map((file) => (file.path === path ? { ...file, content } : file)),
    );
  }, []);

  const saveFile = useCallback(
    async (path: string, force = false): Promise<boolean> => {
      const file = openFilesRef.current.find((candidate) => candidate.path === path);
      if (!file || file.kind === "image") {
        return false;
      }
      if (file.loading || file.saving) {
        return false;
      }
      if (file.content === file.saved) {
        return true;
      }
      if (file.error && !force) {
        return false;
      }
      setOpenFiles((current) =>
        current.map((candidate) =>
          candidate.path === path
            ? { ...candidate, saving: true, error: null }
            : candidate,
        ),
      );
      try {
        if (!force) {
          const stat = await workspaceFileStat(workspace, path);
          if (file.modifiedMs > 0 && stat.modifiedMs !== file.modifiedMs) {
            throw new Error("This file changed on disk. Reload it or overwrite it.");
          }
        }
        const cleaned = cleanForSave(file.content, getSaveCleanup());
        const text = await writeWorkspaceText(
          workspace,
          path,
          applyEol(cleaned, file.eol),
        );
        const saved = normalizeEol(text.content);
        setOpenFiles((current) =>
          current.map((candidate) =>
            candidate.path === path
              ? {
                  ...candidate,
                  content: saved,
                  saved,
                  modifiedMs: text.modifiedMs,
                  bytes: text.bytes,
                  saving: false,
                  loaded: true,
                  error: null,
                  diskChanged: false,
                  diskChangedBy: null,
                  eol: detectEol(text.content),
                  indent: detectIndent(saved),
                }
              : candidate,
          ),
        );
        window.dispatchEvent(new CustomEvent("codie-git", { detail: workspace }));
        return true;
      } catch (error) {
        setOpenFiles((current) =>
          current.map((candidate) =>
            candidate.path === path
              ? { ...candidate, saving: false, error: errorMessage(error) }
              : candidate,
          ),
        );
        return false;
      }
    },
    [workspace],
  );

  const reloadFile = useCallback(
    (path: string) => {
      const file = openFilesRef.current.find((candidate) => candidate.path === path);
      if (
        file &&
        file.content !== file.saved &&
        !window.confirm(`Discard your edits to ${file.name}?`)
      ) {
        return;
      }
      setExternalError(null);
      void loadFile(path);
    },
    [loadFile],
  );

  const dismissDiskChange = useCallback((path: string) => {
    setOpenFiles((current) =>
      current.map((candidate) =>
        candidate.path === path
          ? { ...candidate, diskChanged: false, diskChangedBy: null }
          : candidate,
      ),
    );
  }, []);

  // The agent finished writing a file that is open here: reload clean buffers
  // immediately and flag dirty ones instead of overwriting the user's edits.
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
      const file = openFilesRef.current.find((candidate) => candidate.path === path);
      if (!file || file.loading) {
        return;
      }
      if (file.content === file.saved) {
        setExternalError(null);
        void loadFile(path);
        return;
      }
      setOpenFiles((current) =>
        current.map((candidate) =>
          candidate.path === path
            ? { ...candidate, diskChanged: true, diskChangedBy: "agent" }
            : candidate,
        ),
      );
    };
    window.addEventListener("codie-file-changed", onChanged);
    return () => window.removeEventListener("codie-file-changed", onChanged);
  }, [loadFile]);

  const closeFile = useCallback(
    (path: string) => {
      const current = openFilesRef.current;
      const index = current.findIndex((candidate) => candidate.path === path);
      if (index === -1) {
        return;
      }
      const file = current[index];
      if (
        file.content !== file.saved &&
        file.content.length > 0 &&
        !window.confirm(`Discard unsaved changes to ${file.name}?`)
      ) {
        return;
      }
      const remaining = current.filter((candidate) => candidate.path !== path);
      openFilesRef.current = remaining;
      setOpenFiles(remaining);
      setDiscarded((value) => ({ path, nonce: (value?.nonce ?? 0) + 1 }));
      if (activePath === path) {
        const next = remaining[Math.max(0, index - 1)] ?? remaining[0] ?? null;
        setActivePath(next?.path ?? null);
        if (!next) {
          setShowChat(true);
        } else if (!next.loaded && !next.loading) {
          void loadFile(next.path);
        }
      }
    },
    [activePath, loadFile],
  );

  const openInVsCode = useCallback(
    async (path: string) => {
      const file = openFilesRef.current.find((candidate) => candidate.path === path);
      if (file && file.content !== file.saved) {
        const saved = await saveFile(path);
        if (!saved) {
          setExternalError("Save the file before opening it in VS Code.");
          return;
        }
      }
      try {
        await openInEditor(workspace, path, path === activePath ? cursorLine : 1);
        setExternalError(null);
      } catch (error) {
        setExternalError(errorMessage(error));
      }
    },
    [activePath, cursorLine, saveFile, workspace],
  );

  const toggleWordWrap = useCallback(() => {
    setWordWrap((value) => !value);
  }, []);

  const requestHistory = useCallback((action: "undo" | "redo") => {
    historyNonce.current += 1;
    setHistorySignal({ action, nonce: historyNonce.current });
  }, []);

  const active = openFiles.find((file) => file.path === activePath) ?? null;
  const dirty = active ? active.content !== active.saved : false;

  const dirtyCount = useMemo(
    () => openFiles.filter((file) => file.kind === "text" && file.content !== file.saved).length,
    [openFiles],
  );
  useEffect(() => {
    onDirtyCountChange?.(dirtyCount);
  }, [dirtyCount, onDirtyCountChange]);
  const isImage = active?.kind === "image";
  const canPreview = active ? active.kind === "text" && isMarkdownPath(active.path) : false;
  const showPreview = canPreview && previewMode !== "off" && diffMode === "off";

  const askCodie = useCallback(() => {
    if (!active) {
      return;
    }
    setShowChat(true);
    window.dispatchEvent(
      new CustomEvent("codie-composer-insert", {
        detail: { workspace, text: buildAskPrompt(active.path, selection) },
      }),
    );
  }, [active, selection, workspace]);

  const addToContext = useCallback(() => {
    if (!active) {
      return;
    }
    setShowChat(true);
    window.dispatchEvent(
      new CustomEvent("codie-composer-insert", {
        detail: { workspace, text: mentionPath(active.path) },
      }),
    );
  }, [active, workspace]);

  const copyPath = useCallback(() => {
    if (!active) {
      return;
    }
    void copyText(pathReference(active.path, selection)).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  }, [active, selection]);

  // The change gutter and the HEAD diff both compare against the committed file.
  useEffect(() => {
    setDiffMode("off");
    setPreviewMode("off");
    setLightboxOpen(false);
    setCommentLine(null);
    setCommentText("");
  }, [activePath]);

  useEffect(() => {
    if (!activePath || isImageName(activePath)) {
      setHeadText(undefined);
      return;
    }
    let alive = true;
    const target = workspace;
    setHeadText(undefined);
    void workspaceHeadText(target, activePath)
      .then((value) => {
        if (alive && workspaceRef.current === target) {
          setHeadText(value);
        }
      })
      .catch(() => {
        if (alive) {
          setHeadText(null);
        }
      });
    return () => {
      alive = false;
    };
  }, [activePath, active?.modifiedMs, workspace, headNonce]);

  useEffect(() => {
    const onGit = () => setHeadNonce((value) => value + 1);
    window.addEventListener("codie-git", onGit);
    return () => window.removeEventListener("codie-git", onGit);
  }, []);

  useEffect(() => {
    if (!active || active.kind === "image" || headText === undefined) {
      setChangeMarkers([]);
      return;
    }
    const id = window.setTimeout(() => {
      setChangeMarkers(lineChangeMarkers(headText ?? "", active.content));
    }, 250);
    return () => window.clearTimeout(id);
  }, [active?.path, active?.content, headText]);

  const diffText = useMemo(() => {
    if (!active || diffMode === "off") {
      return "";
    }
    if (diffMode === "disk") {
      return buildFilePatch(active.path, active.saved, active.content, "disk", "buffer");
    }
    return buildFilePatch(active.path, headText ?? "", active.content, "HEAD", "working tree");
  }, [active, diffMode, headText]);

  const hasDiffChanges =
    diffMode === "disk"
      ? Boolean(active && active.content !== active.saved)
      : headText !== undefined && Boolean(active && (headText ?? "") !== active.content);

  const jumpToLine = useCallback((line: number) => {
    gotoNonce.current += 1;
    setDiffMode("off");
    setGotoSignal({ line, nonce: gotoNonce.current });
  }, []);

  const toggleDiff = useCallback((mode: "disk" | "head") => {
    setPreviewMode("off");
    setDiffMode((current) => (current === mode ? "off" : mode));
  }, []);

  const togglePreview = useCallback((mode: "preview" | "split") => {
    setDiffMode("off");
    setPreviewMode((current) => (current === mode ? "off" : mode));
  }, []);

  const fileComments = useMemo(() => {
    if (!active) {
      return [];
    }
    const byLine = new Map<number, string[]>();
    for (const comment of reviewComments) {
      if (comment.path !== active.path || comment.side !== "new") {
        continue;
      }
      const list = byLine.get(comment.line) ?? [];
      list.push(comment.text);
      byLine.set(comment.line, list);
    }
    return [...byLine.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([line, texts]) => ({ line, text: texts.join("\n") }));
  }, [active?.path, reviewComments]);

  const openComment = useCallback(() => {
    if (!active) {
      return;
    }
    const line = selection?.text ? selection.startLine : cursorLine;
    const existing = reviewComments.find(
      (comment) =>
        comment.path === active.path && comment.side === "new" && comment.line === line,
    );
    setCommentLine(line);
    setCommentText(existing?.text ?? "");
  }, [active, cursorLine, reviewComments, selection]);

  const saveComment = useCallback(() => {
    if (!active || commentLine === null) {
      return;
    }
    setReviewComment(workspace, {
      scope: "unstaged",
      path: active.path,
      side: "new",
      line: commentLine,
      text: commentText,
    });
    setCommentLine(null);
    setCommentText("");
  }, [active, commentLine, commentText, workspace]);

  const sendReview = useCallback(async () => {
    if (!onSendReview || reviewComments.length === 0 || sendingReview) {
      return;
    }
    setSendingReview(true);
    try {
      const sent = await onSendReview(buildReviewPrompt(reviewComments));
      if (sent) {
        clearReviewComments(workspace);
        setCommentLine(null);
        setCommentText("");
      }
    } finally {
      setSendingReview(false);
    }
  }, [onSendReview, reviewComments, sendingReview, workspace]);

  useEffect(() => {
    if (!appActive) {
      return;
    }
    const id = requestAnimationFrame(() => {
      const selector = showChat ? ".main-chat .cm-content" : ".main-editor .cm-content";
      rootRef.current?.querySelector<HTMLElement>(selector)?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [appActive, showChat, activePath, active?.loaded]);

  return (
    <div className="main-area" ref={rootRef}>
      {openFiles.length > 0 ? (
        <div className="file-tabs main-tabs">
          <div className="file-tab-list" role="tablist" aria-label="Main views">
            <div className={`file-tab${showChat ? " is-active" : ""}`}>
              <button
                type="button"
                role="tab"
                aria-selected={showChat}
                className="file-tab-main"
                title="Chat"
                onClick={() => setShowChat(true)}
              >
                <Icon name="chat" size={12} />
                <span className="file-tab-name">Chat</span>
                {chatRunning ? (
                  <span className="file-tab-running" aria-label="run in progress" />
                ) : null}
              </button>
            </div>
            {openFiles.map((file) => {
              const isActive = !showChat && file.path === activePath;
              const isDirty = file.content !== file.saved && file.content.length > 0;
              return (
                <div key={file.path} className={`file-tab${isActive ? " is-active" : ""}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className="file-tab-main"
                    title={file.path}
                    onClick={() => {
                      setActivePath(file.path);
                      setShowChat(false);
                      if (!file.loaded && !file.loading) {
                        void loadFile(file.path);
                      }
                    }}
                  >
                    <span className="file-tab-name">{file.name}</span>
                    {isDirty ? (
                      <span className="file-tab-dirty" aria-label="unsaved changes" />
                    ) : null}
                  </button>
                  <button
                    type="button"
                    className="file-tab-close"
                    aria-label={`Close ${file.name}`}
                    title={`Close ${file.name}`}
                    onClick={() => closeFile(file.path)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="main-area-body">
        <div className="main-chat" hidden={!showChat}>
          {children}
        </div>

        {!showChat && !active ? (
          <div className="main-editor" hidden={false}>
            <p className="file-note">Opening…</p>
          </div>
        ) : null}

        {active ? (
          <div className="main-editor" hidden={showChat}>
            {isImage ? (
              <>
                <div className="file-meta" title={active.path}>
                  <span className="file-meta-path">{active.path}</span>
                  {active.error ? (
                    <span className="file-meta-error">{active.error}</span>
                  ) : null}
                  <span className="file-meta-status">Image · {formatBytes(active.bytes)}</span>
                  <div className="file-meta-actions">
                    <button
                      type="button"
                      title="Add this file to the chat context"
                      onClick={addToContext}
                    >
                      Context
                    </button>
                    <button
                      type="button"
                      title="Copy path"
                      onClick={copyPath}
                    >
                      {copied ? "Copied" : "Copy"}
                    </button>
                    {editorStatus?.vscode ? (
                      <button
                        type="button"
                        className="file-external"
                        title="Open in VS Code"
                        onClick={() => void openInVsCode(active.path)}
                      >
                        VS Code
                      </button>
                    ) : null}
                    <button
                      type="button"
                      title="Reveal in file manager"
                      onClick={() =>
                        void revealPath(workspace, active.path).catch(() => undefined)
                      }
                    >
                      Reveal
                    </button>
                  </div>
                </div>
                <div className="editor-image">
                  {active.loading ? (
                    <p className="file-note">Loading…</p>
                  ) : active.error ? (
                    <div className="file-error">
                      <Icon name="file" size={18} />
                      <strong>{active.name}</strong>
                      <p>{active.error}</p>
                      <button type="button" onClick={() => reloadFile(active.path)}>
                        Try again
                      </button>
                    </div>
                  ) : active.imageUrl ? (
                    <>
                      <img
                        src={active.imageUrl}
                        alt={active.name}
                        onClick={() => setLightboxOpen(true)}
                      />
                      <span className="editor-image-hint">Click to zoom</span>
                    </>
                  ) : (
                    <p className="file-note">No preview</p>
                  )}
                </div>
              </>
            ) : (
              <>
            <div className="file-meta" title={active.path}>
              <span className="file-meta-path">{active.path}</span>
              {active.error ? (
                <span className="file-meta-error">{active.error}</span>
              ) : active.diskChanged ? (
                <span className="file-meta-hint">
                  {active.diskChangedBy === "agent"
                    ? "Agent changed this file"
                    : "Changed on disk"}
                </span>
              ) : active.saving ? (
                <span className="file-meta-hint">Saving…</span>
              ) : dirty ? (
                <span className="file-meta-hint">Unsaved</span>
              ) : null}
              <span className="file-meta-cursor">
                Ln {cursorLine}, Col {cursorColumn}
              </span>
              <span className="file-meta-status" title={`${active.bytes} bytes`}>
                {languageLabel(active.path)}
                {" · "}
                {active.indent.tabs ? "Tabs" : `Spaces ${active.indent.width}`}
                {" · "}
                {active.eol === "\r\n" ? "CRLF" : "LF"}
                {" · UTF-8 · "}
                {formatBytes(active.bytes)}
              </span>
              <div className="file-meta-actions">
                <button
                  type="button"
                  title="Ask Codie about the selection (⌘↵)"
                  onClick={askCodie}
                >
                  Ask
                </button>
                <button
                  type="button"
                  title="Add this file to the chat context"
                  onClick={addToContext}
                >
                  Context
                </button>
                <button
                  type="button"
                  title="Copy path (includes the line range when text is selected)"
                  onClick={copyPath}
                >
                  {copied ? "Copied" : "Copy"}
                </button>
                <button
                  type="button"
                  className={diffMode === "disk" ? "is-active" : ""}
                  aria-pressed={diffMode === "disk"}
                  title="Show unsaved changes"
                  onClick={() => toggleDiff("disk")}
                >
                  Diff
                </button>
                <button
                  type="button"
                  className={diffMode === "head" ? "is-active" : ""}
                  aria-pressed={diffMode === "head"}
                  title="Show changes against the last commit"
                  onClick={() => toggleDiff("head")}
                >
                  HEAD
                </button>
                {canPreview ? (
                  <>
                    <button
                      type="button"
                      className={previewMode === "preview" ? "is-active" : ""}
                      aria-pressed={previewMode === "preview"}
                      title="Render this Markdown"
                      onClick={() => togglePreview("preview")}
                    >
                      Preview
                    </button>
                    <button
                      type="button"
                      className={previewMode === "split" ? "is-active" : ""}
                      aria-pressed={previewMode === "split"}
                      title="Show the editor and the rendered Markdown side by side"
                      onClick={() => togglePreview("split")}
                    >
                      Split
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  title="Leave a review comment on the selection (or current line)"
                  onClick={openComment}
                >
                  Comment
                </button>
                {reviewComments.length > 0 ? (
                  <button
                    type="button"
                    className="file-save"
                    title="Send every review comment to Codie"
                    disabled={sendingReview || !onSendReview}
                    onClick={() => void sendReview()}
                  >
                    {sendingReview ? "Sending…" : `Send review (${reviewComments.length})`}
                  </button>
                ) : null}
                <button
                  type="button"
                  title="Undo (⌘Z)"
                  aria-label="Undo"
                  disabled={!history.canUndo}
                  onClick={() => requestHistory("undo")}
                >
                  ↶
                </button>
                <button
                  type="button"
                  title="Redo (⇧⌘Z)"
                  aria-label="Redo"
                  disabled={!history.canRedo}
                  onClick={() => requestHistory("redo")}
                >
                  ↷
                </button>
                <button
                  type="button"
                  className={wordWrap ? "is-active" : ""}
                  title="Toggle word wrap (⌥Z)"
                  aria-pressed={wordWrap}
                  onClick={toggleWordWrap}
                >
                  Wrap
                </button>
                {active.diskChanged ? (
                  <>
                    <button type="button" onClick={() => reloadFile(active.path)}>
                      Reload
                    </button>
                    <button type="button" onClick={() => dismissDiskChange(active.path)}>
                      Keep mine
                    </button>
                  </>
                ) : null}
                {active.error ? (
                  <>
                    <button type="button" onClick={() => reloadFile(active.path)}>
                      Reload
                    </button>
                    <button type="button" onClick={() => void saveFile(active.path, true)}>
                      Overwrite
                    </button>
                  </>
                ) : null}
                {editorStatus?.vscode ? (
                  <button
                    type="button"
                    className="file-external"
                    title="Save and open in VS Code"
                    onClick={() => void openInVsCode(active.path)}
                  >
                    VS Code
                  </button>
                ) : null}
                <button
                  type="button"
                  title="Reveal in file manager"
                  onClick={() =>
                    void revealPath(workspace, active.path).catch(() => undefined)
                  }
                >
                  Reveal
                </button>
                <button
                  type="button"
                  className="file-save"
                  disabled={!dirty || active.saving || Boolean(active.error)}
                  onClick={() => void saveFile(active.path)}
                >
                  Save
                </button>
              </div>
            </div>
            {commentLine !== null ? (
              <div className="editor-comment-compose">
                <span className="editor-comment-line">
                  Review comment on line {commentLine}
                </span>
                <textarea
                  autoFocus
                  rows={2}
                  value={commentText}
                  placeholder="Leave a review comment…"
                  onChange={(event) => setCommentText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      saveComment();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      setCommentLine(null);
                    }
                  }}
                />
                <div className="editor-comment-actions">
                  <button type="button" onClick={saveComment}>
                    {commentText.trim() ? "Save" : "Clear"}
                  </button>
                  <button type="button" onClick={() => setCommentLine(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
            {externalError ? (
              <div className="file-external-error" role="alert">
                {externalError}
              </div>
            ) : null}
            <div className="file-editor-area">
              <div
                className="file-editor-host"
                hidden={diffMode !== "off" || previewMode === "preview"}
              >
                {active.loading ? (
                  <p className="file-note">Loading…</p>
                ) : active.error && active.content.length === 0 && active.saved.length === 0 ? (
                  <div className="file-error">
                    <Icon name="file" size={18} />
                    <strong>{active.name}</strong>
                    <p>{active.error}</p>
                    <button type="button" onClick={() => reloadFile(active.path)}>
                      Try again
                    </button>
                  </div>
                ) : (
                  <FileEditor
                    path={active.path}
                    value={active.content}
                    indent={active.indent}
                    wordWrap={wordWrap}
                    onChange={(value) => changeFile(active.path, value)}
                    onSave={() => void saveFile(active.path)}
                    onToggleWrap={toggleWordWrap}
                    onCursor={(line, column) => {
                      setCursorLine(line);
                      setCursorColumn(column);
                    }}
                    onSelectionChange={setSelection}
                    onAsk={askCodie}
                    onHistoryChange={(canUndo, canRedo) => {
                      setHistory((current) =>
                        current.canUndo === canUndo && current.canRedo === canRedo
                          ? current
                          : { canUndo, canRedo },
                      );
                    }}
                    historySignal={historySignal}
                    changeMarkers={changeMarkers}
                    reviewComments={fileComments}
                    gotoSignal={gotoSignal}
                    discard={discarded}
                  />
                )}
              </div>
              {showPreview ? (
                <div className="editor-preview">
                  <Markdown
                    content={active.content}
                    dark={dark}
                    streaming={false}
                    workspace={workspace}
                    onOpenUrl={(url) => void openExternal(url).catch(() => undefined)}
                    onReveal={(path) =>
                      void revealPath(workspace, path).catch(() => undefined)
                    }
                  />
                </div>
              ) : null}
              {diffMode !== "off" ? (
                <div className="editor-diff">
                  <div className="editor-diff-bar">
                    <strong>{diffMode === "disk" ? "Unsaved changes" : "Changes vs HEAD"}</strong>
                    <span className="editor-diff-hint">
                      Click a line number to open the editor there
                    </span>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => setDiffMode("off")}
                    >
                      Back to editor
                    </button>
                  </div>
                  {diffMode === "head" && headText === undefined ? (
                    <p className="file-note">Loading HEAD…</p>
                  ) : hasDiffChanges ? (
                    <DiffView
                      text={diffText}
                      onLineClick={(side, line) => {
                        if (side === "new") {
                          jumpToLine(line);
                        }
                      }}
                    />
                  ) : (
                    <p className="file-note">No changes</p>
                  )}
                </div>
              ) : null}
            </div>
              </>
            )}
          </div>
        ) : null}
      </div>
      {lightboxOpen && active?.imageUrl ? (
        <Lightbox
          src={active.imageUrl}
          alt={active.name}
          path={active.path}
          onReveal={(path) => void revealPath(workspace, path).catch(() => undefined)}
          onClose={() => setLightboxOpen(false)}
        />
      ) : null}
    </div>
  );
}
