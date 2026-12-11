import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseUnifiedDiff, type DiffRow } from "../../lib/diff";
import {
  workspaceChanges,
  workspaceDiff,
  type ChangeScope,
  type ChangedFile,
} from "../../lib/ipc";
import { buildReviewPrompt, type ReviewComment } from "../../lib/review";
import {
  clearReviewComments,
  removeReviewComment,
  setReviewComment,
  useReviewComments,
} from "../../lib/reviewStore";
import { Icon } from "../icons";
import { PaneFrame } from "./PaneFrame";

interface DiffState {
  text?: string;
  loading?: boolean;
  error?: string;
}

interface ChangesPaneProps {
  workspace: string;
  refreshKey: number;
  onClose: () => void;
  onSendReview: (text: string) => Promise<boolean>;
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  return error instanceof Error ? error.message : String(error);
}

function splitPath(path: string): { dir: string; name: string } {
  const index = path.lastIndexOf("/");
  return index === -1
    ? { dir: "", name: path }
    : { dir: path.slice(0, index), name: path.slice(index + 1) };
}

function statusTone(status: string): string {
  switch (status) {
    case "A":
    case "?":
      return "is-added";
    case "D":
    case "U":
      return "is-deleted";
    case "R":
    case "C":
      return "is-renamed";
    default:
      return "is-modified";
  }
}

function ReviewMetaRow({ row }: { row: DiffRow }) {
  const text = row.text ?? "";
  if (text.startsWith("--- ") || text.startsWith("diff ")) {
    return null;
  }
  if (text.startsWith("+++ ")) {
    const file = text.slice(4).trim().replace(/^b\//, "");
    return (
      <tr className="diff-file">
        <td colSpan={4}>
          <span className="diff-file-label">
            <Icon name="file" size={12} />
            <span>{file}</span>
          </span>
        </td>
      </tr>
    );
  }
  return (
    <tr className="diff-meta is-hunk">
      <td colSpan={4}>{text}</td>
    </tr>
  );
}

interface ComposerProps {
  composer: ReviewComment;
  existing: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onRemove: () => void;
}

function CommentComposer({
  composer,
  existing,
  onChange,
  onSave,
  onCancel,
  onRemove,
}: ComposerProps) {
  return (
    <tr className="review-compose-row">
      <td colSpan={4}>
        <div className="review-compose">
          <div className="review-compose-head">
            <Icon name="chat" size={11} />
            <span>
              {composer.side === "old" ? "Old" : "New"} line {composer.line}
            </span>
          </div>
          <textarea
            autoFocus
            value={composer.text}
            placeholder="Leave a review comment…"
            spellCheck
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onCancel();
              } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                onSave();
              }
            }}
          />
          <div className="review-compose-actions">
            {existing ? (
              <button type="button" className="is-danger" onClick={onRemove}>
                Remove
              </button>
            ) : null}
            <button type="button" onClick={onCancel}>
              Cancel
            </button>
            <button type="button" className="is-primary" onClick={onSave}>
              Comment
            </button>
          </div>
        </div>
      </td>
    </tr>
  );
}

interface ReviewDiffProps {
  patch: string;
  comments: Map<string, ReviewComment>;
  composer: ReviewComment | null;
  onOpen: (side: "old" | "new", line: number) => void;
  onEdit: (comment: ReviewComment) => void;
  onDraft: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onRemove: () => void;
}

function ReviewDiff({
  patch,
  comments,
  composer,
  onOpen,
  onEdit,
  onDraft,
  onSave,
  onCancel,
  onRemove,
}: ReviewDiffProps) {
  const rows = useMemo(() => parseUnifiedDiff(patch), [patch]);
  const hasLines = rows.some((row) => row.kind !== "meta");
  if (!hasLines) {
    return (
      <p className="file-note">No textual changes in this diff (binary or metadata only).</p>
    );
  }

  const composerFor = (side: "old" | "new", line: number | null) =>
    composer && composer.side === side && composer.line === line ? composer : null;

  const openLine = (side: "old" | "new", line: number) => {
    // Let native text selection win so copying diff lines does not open a comment.
    if (window.getSelection()?.toString()) {
      return;
    }
    onOpen(side, line);
  };

  return (
    <div className="diff-view review-diff" tabIndex={0} aria-label="File diff">
      <table>
        <colgroup>
          <col className="diff-col-no" />
          <col className="diff-col-code" />
          <col className="diff-col-no" />
          <col className="diff-col-code" />
        </colgroup>
        <tbody>
          {rows.map((row, index) => {
            if (row.kind === "meta") {
              return <ReviewMetaRow key={index} row={row} />;
            }
            const oldComment = row.leftNo ? comments.get(`old:${row.leftNo}`) : undefined;
            const newComment = row.rightNo ? comments.get(`new:${row.rightNo}`) : undefined;
            const oldComposer = composerFor("old", row.leftNo);
            const newComposer = composerFor("new", row.rightNo);
            const leftTone =
              row.kind === "add" ? "empty" : row.kind === "context" ? "context" : "del";
            const rightTone =
              row.kind === "del" ? "empty" : row.kind === "context" ? "context" : "add";
            return (
              <Fragment key={index}>
                <tr className={`diff-row is-${row.kind}`}>
                  <td className={`diff-no is-${leftTone}`}>
                    {row.leftNo ?? ""}
                    {oldComment ? <span className="review-dot" aria-hidden="true" /> : null}
                  </td>
                  <td
                    className={`diff-code diff-left is-${leftTone}${row.leftNo ? " review-line" : ""}`}
                    title={row.leftNo ? `Comment on old line ${row.leftNo}` : undefined}
                    onClick={() => {
                      if (row.leftNo !== null) {
                        openLine("old", row.leftNo);
                      }
                    }}
                  >
                    {row.left}
                  </td>
                  <td className={`diff-no diff-right-no is-${rightTone}`}>
                    {row.rightNo ?? ""}
                    {newComment ? <span className="review-dot" aria-hidden="true" /> : null}
                  </td>
                  <td
                    className={`diff-code diff-right is-${rightTone}${row.rightNo ? " review-line" : ""}`}
                    title={row.rightNo ? `Comment on new line ${row.rightNo}` : undefined}
                    onClick={() => {
                      if (row.rightNo !== null) {
                        openLine("new", row.rightNo);
                      }
                    }}
                  >
                    {row.right}
                  </td>
                </tr>
                {oldComment && !oldComposer ? (
                  <tr className="review-comment-row">
                    <td colSpan={4}>
                      <button
                        type="button"
                        className="review-comment"
                        onClick={() => onEdit(oldComment)}
                      >
                        <Icon name="chat" size={11} />
                        <span>{oldComment.text}</span>
                      </button>
                    </td>
                  </tr>
                ) : null}
                {newComment && !newComposer ? (
                  <tr className="review-comment-row">
                    <td colSpan={4}>
                      <button
                        type="button"
                        className="review-comment"
                        onClick={() => onEdit(newComment)}
                      >
                        <Icon name="chat" size={11} />
                        <span>{newComment.text}</span>
                      </button>
                    </td>
                  </tr>
                ) : null}
                {oldComposer ? (
                  <CommentComposer
                    composer={oldComposer}
                    existing={Boolean(oldComment)}
                    onChange={onDraft}
                    onSave={onSave}
                    onCancel={onCancel}
                    onRemove={onRemove}
                  />
                ) : null}
                {newComposer ? (
                  <CommentComposer
                    composer={newComposer}
                    existing={Boolean(newComment)}
                    onChange={onDraft}
                    onSave={onSave}
                    onCancel={onCancel}
                    onRemove={onRemove}
                  />
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Working-tree review: staged/unstaged file list, diffs, and line comments. */
export function ChangesPane({ workspace, refreshKey, onClose, onSendReview }: ChangesPaneProps) {
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;

  const [scope, setScope] = useState<ChangeScope>("unstaged");
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const [files, setFiles] = useState<ChangedFile[]>([]);
  const [filesLoading, setFilesLoading] = useState(true);
  const [filesError, setFilesError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({});
  const comments = useReviewComments(workspace);
  const [composer, setComposer] = useState<ReviewComment | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  const loadFiles = useCallback(async () => {
    const target = workspace;
    const targetScope = scope;
    setFilesLoading(true);
    setFilesError("");
    try {
      const next = await workspaceChanges(target, targetScope);
      if (workspaceRef.current !== target || scopeRef.current !== targetScope) {
        return;
      }
      setFiles(next);
      setSelected((current) =>
        current && next.some((file) => file.path === current)
          ? current
          : (next[0]?.path ?? null),
      );
    } catch (error) {
      if (workspaceRef.current !== target || scopeRef.current !== targetScope) {
        return;
      }
      setFilesError(errorMessage(error));
    } finally {
      if (workspaceRef.current === target && scopeRef.current === targetScope) {
        setFilesLoading(false);
      }
    }
  }, [scope, workspace]);

  const loadDiff = useCallback(
    async (path: string, targetScope: ChangeScope) => {
      const target = workspace;
      const key = `${targetScope}:${path}`;
      setDiffs((current) => ({ ...current, [key]: { loading: true } }));
      try {
        const text = await workspaceDiff(target, path, targetScope);
        if (workspaceRef.current !== target || scopeRef.current !== targetScope) {
          return;
        }
        setDiffs((current) => ({ ...current, [key]: { text } }));
      } catch (error) {
        if (workspaceRef.current !== target || scopeRef.current !== targetScope) {
          return;
        }
        setDiffs((current) => ({
          ...current,
          [key]: { error: errorMessage(error) },
        }));
      }
    },
    [workspace],
  );

  useEffect(() => {
    void loadFiles();
  }, [loadFiles, refreshKey]);

  const previousWorkspace = useRef(workspace);
  useEffect(() => {
    if (previousWorkspace.current !== workspace) {
      previousWorkspace.current = workspace;
      clearReviewComments(workspace);
    }
    setComposer(null);
    setSent(false);
    setDiffs({});
  }, [workspace]);

  useEffect(() => {
    setComposer(null);
  }, [scope, selected]);

  const filesMatchScope =
    files.length > 0 && files.every((file) => file.staged === (scope === "staged"));

  useEffect(() => {
    if (!selected || !filesMatchScope) {
      return;
    }
    void loadDiff(selected, scope);
  }, [files, filesMatchScope, loadDiff, scope, selected]);

  const refresh = useCallback(() => {
    void loadFiles();
  }, [loadFiles]);

  const changeScope = useCallback(
    (value: ChangeScope) => {
      if (value === scope) {
        return;
      }
      setScope(value);
      setFiles([]);
      setSelected(null);
      setFilesError("");
      setFilesLoading(true);
    },
    [scope],
  );

  const activeComments = useMemo(() => {
    const map = new Map<string, ReviewComment>();
    for (const comment of comments) {
      if (comment.scope === scope && comment.path === selected) {
        map.set(`${comment.side}:${comment.line}`, comment);
      }
    }
    return map;
  }, [comments, scope, selected]);

  const openComment = useCallback(
    (side: "old" | "new", line: number) => {
      if (!selected) {
        return;
      }
      const existing = activeComments.get(`${side}:${line}`);
      setComposer({
        scope,
        path: selected,
        side,
        line,
        text: existing?.text ?? "",
      });
    },
    [activeComments, scope, selected],
  );

  const editComment = useCallback((comment: ReviewComment) => {
    setComposer({ ...comment });
  }, []);

  const saveComment = useCallback(() => {
    if (!composer) {
      return;
    }
    setReviewComment(workspace, composer);
    setComposer(null);
    setSent(false);
  }, [composer, workspace]);

  const removeComment = useCallback(() => {
    if (!composer) {
      return;
    }
    removeReviewComment(workspace, composer);
    setComposer(null);
    setSent(false);
  }, [composer, workspace]);

  const sendReview = useCallback(async () => {
    if (comments.length === 0 || sending) {
      return;
    }
    setSending(true);
    try {
      const sentOk = await onSendReview(buildReviewPrompt(comments));
      if (sentOk) {
        clearReviewComments(workspace);
        setComposer(null);
        setSent(true);
      }
    } finally {
      setSending(false);
    }
  }, [comments, onSendReview, sending, workspace]);

  const diffKey = selected ? `${scope}:${selected}` : "";
  const diff = diffKey ? diffs[diffKey] : undefined;
  const selectedFile = files.find((file) => file.path === selected) ?? null;

  // Comments live in a shared store, so hiding the pane keeps them for the editor.
  const requestClose = useCallback(() => {
    onClose();
  }, [onClose]);

  return (
    <PaneFrame
      title="Changes"
      icon="file"
      onClose={requestClose}
      bodyClassName="pane-body-flush"
      actions={
        <button
          type="button"
          className="icon-button plain pane-action"
          title="Refresh changes"
          aria-label="Refresh changes"
          onClick={refresh}
        >
          <Icon name="refresh" size={13} />
        </button>
      }
    >
      <div className="changes-shell">
        <div className="changes-scope" role="tablist" aria-label="Change scope">
          {(["unstaged", "staged"] as ChangeScope[]).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={scope === value}
              className={`changes-scope-tab${scope === value ? " is-active" : ""}`}
              onClick={() => changeScope(value)}
            >
              {value === "unstaged" ? "Unstaged" : "Staged"}
            </button>
          ))}
          <span className="changes-count">
            {filesLoading ? "…" : `${files.length} ${files.length === 1 ? "file" : "files"}`}
          </span>
        </div>

        {filesError ? (
          <p className="file-note is-error">{filesError}</p>
        ) : filesLoading && files.length === 0 ? (
          <p className="file-note">Loading changes…</p>
        ) : files.length === 0 ? (
          <div className="changes-empty">
            <Icon name="check" size={18} />
            <strong>No {scope} changes</strong>
            <p>
              {scope === "unstaged"
                ? "The working tree matches the index."
                : "The index matches HEAD."}
            </p>
          </div>
        ) : (
          <div className="changes-files" role="listbox" aria-label="Changed files">
            {files.map((file) => {
              const parts = splitPath(file.path);
              return (
                <button
                  key={file.path}
                  type="button"
                  role="option"
                  aria-selected={selected === file.path}
                  className={`change-row${selected === file.path ? " is-active" : ""}`}
                  title={file.path}
                  onClick={() => setSelected(file.path)}
                >
                  <span className={`change-status ${statusTone(file.status)}`}>
                    {file.status}
                  </span>
                  <span className="change-path">
                    <span className="change-name">{parts.name}</span>
                    {parts.dir ? <span className="change-dir">{parts.dir}</span> : null}
                  </span>
                  <span className="change-stats">
                    {file.additions > 0 ? (
                      <span className="change-add">+{file.additions}</span>
                    ) : null}
                    {file.deletions > 0 ? (
                      <span className="change-del">-{file.deletions}</span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {files.length > 0 ? (
          <div className="changes-diff">
            {!selected || !selectedFile ? (
              <p className="file-note">Select a file to review its diff.</p>
            ) : diff?.loading ? (
              <p className="file-note">Loading diff…</p>
            ) : diff?.error ? (
              <div className="file-error">
                <Icon name="file" size={18} />
                <strong>{selectedFile.path}</strong>
                <p>{diff.error}</p>
                <button type="button" onClick={() => void loadDiff(selected, scope)}>
                  Try again
                </button>
              </div>
            ) : diff?.text ? (
              <ReviewDiff
                patch={diff.text}
                comments={activeComments}
                composer={composer}
                onOpen={openComment}
                onEdit={editComment}
                onDraft={(text) => setComposer((current) => (current ? { ...current, text } : null))}
                onSave={saveComment}
                onCancel={() => setComposer(null)}
                onRemove={removeComment}
              />
            ) : (
              <p className="file-note">Loading diff…</p>
            )}
          </div>
        ) : null}

        <footer className="review-bar">
          <span className="review-count">
            {comments.length === 0
              ? "Click a line to comment"
              : `${comments.length} comment${comments.length === 1 ? "" : "s"}`}
          </span>
          {sent ? <span className="review-sent">Sent to Codie</span> : null}
          <button
            type="button"
            className="review-send"
            disabled={comments.length === 0 || sending}
            onClick={() => void sendReview()}
          >
            {sending ? "Sending…" : "Send review"}
          </button>
        </footer>
      </div>
    </PaneFrame>
  );
}
