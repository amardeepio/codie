import { useMemo, useState } from "react";
import { Icon } from "../../components/icons";
import { diffStats, parseUnifiedDiff, type DiffStats, type DiffRow } from "../../lib/diff";

export function diffSummary(text: string): DiffStats {
  return diffStats(parseUnifiedDiff(text));
}

export type DiffLineClick = (side: "old" | "new", line: number) => void;

/** Side-by-side, line-numbered view of a unified diff. Removed and added
 * lines that replace each other share a row, and file/hunk headers are
 * rendered as compact separators instead of raw diff metadata. */
export function DiffView({
  text,
  onLineClick,
}: {
  text: string;
  onLineClick?: DiffLineClick;
}) {
  const rows = useMemo(() => parseUnifiedDiff(text), [text]);

  return (
    <div className="diff-view" tabIndex={0} aria-label="File diff">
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
              return <DiffMetaRow key={index} row={row} />;
            }
            return <DiffLineRow key={index} row={row} onLineClick={onLineClick} />;
          })}
        </tbody>
      </table>
    </div>
  );
}

function DiffMetaRow({ row }: { row: DiffRow }) {
  const text = row.text ?? "";
  // `--- a/file` and `+++ b/file` describe the same file; show it once.
  if (text.startsWith("--- ") || text.startsWith("diff ")) {
    return null;
  }
  if (text.startsWith("+++ ")) {
    const { dir, name } = splitPath(fileLabel(text));
    return (
      <tr className="diff-file">
        <td colSpan={4}>
          <span className="diff-file-label">
            <Icon name="file" size={12} />
            {dir ? <span className="diff-file-dir">{dir}</span> : null}
            <span className="diff-file-name">{name}</span>
          </span>
        </td>
      </tr>
    );
  }
  const hunk = text.startsWith("@@");
  return (
    <tr className={`diff-meta${hunk ? " is-hunk" : ""}`}>
      <td colSpan={4}>{text}</td>
    </tr>
  );
}

function DiffLineRow({
  row,
  onLineClick,
}: {
  row: DiffRow;
  onLineClick?: DiffLineClick;
}) {
  const leftTone = row.kind === "add" ? "empty" : row.kind === "context" ? "context" : "del";
  const rightTone = row.kind === "del" ? "empty" : row.kind === "context" ? "context" : "add";

  return (
    <tr className={`diff-row is-${row.kind}`}>
      <td className={`diff-no is-${leftTone}`}>
        {renderNumber(row.leftNo, "old", onLineClick)}
      </td>
      <td className={`diff-code diff-left is-${leftTone}`}>{row.left}</td>
      <td className={`diff-no diff-right-no is-${rightTone}`}>
        {renderNumber(row.rightNo, "new", onLineClick)}
      </td>
      <td className={`diff-code diff-right is-${rightTone}`}>{row.right}</td>
    </tr>
  );
}

function renderNumber(
  line: number | null | undefined,
  side: "old" | "new",
  onLineClick?: DiffLineClick,
) {
  if (line === null || line === undefined) {
    return "";
  }
  if (!onLineClick) {
    return line;
  }
  return (
    <button
      type="button"
      className="diff-no-button"
      title={`Jump to line ${line}`}
      onClick={() => onLineClick(side, line)}
    >
      {line}
    </button>
  );
}

function fileLabel(header: string): string {
  return header
    .replace(/^\+\+\+ /, "")
    .split("\t")[0]
    .trim()
    .replace(/^[ab]\//, "");
}

function splitPath(path: string): { dir: string; name: string } {
  const slash = path.lastIndexOf("/");
  return slash === -1
    ? { dir: "", name: path }
    : { dir: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}

interface FilePreviewProps {
  text: string;
  /** Lines rendered before the expand control appears. */
  limit?: number;
}

/** Numbered file content, as written by the `write` tool. */
export function FilePreview({ text, limit = 400 }: FilePreviewProps) {
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => text.replace(/\n$/, "").split("\n"), [text]);
  const visible = expanded ? lines : lines.slice(0, limit);

  return (
    <div className="file-preview">
      <div className="file-preview-lines">
        {visible.map((line, index) => (
          <div className="file-line" key={index}>
            <span className="file-no" aria-hidden="true">
              {index + 1}
            </span>
            <span className="file-text">{line || " "}</span>
          </div>
        ))}
      </div>
      {lines.length > limit ? (
        <button type="button" className="link-button" onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Show fewer lines" : `Show all ${lines.length} lines`}
        </button>
      ) : null}
    </div>
  );
}
