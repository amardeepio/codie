/** One row of a side-by-side unified diff. */
export interface DiffRow {
  /** `change` pairs one removed and one added line on the same row. */
  kind: "context" | "change" | "del" | "add" | "meta";
  leftNo: number | null;
  rightNo: number | null;
  left: string;
  right: string;
  text?: string;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Git headers that carry no source lines and should not render as context. */
const METADATA_PREFIXES = [
  "index ",
  "new file mode ",
  "deleted file mode ",
  "old mode ",
  "new mode ",
  "similarity index ",
  "dissimilarity index ",
  "rename from ",
  "rename to ",
  "copy from ",
  "copy to ",
  "Binary files ",
];

/**
 * Parses a unified diff into rows for a two-column view. Runs of removed and
 * added lines are paired so a replacement occupies one aligned row instead of
 * two ragged blocks. Lines outside a hunk header are shown as context so
 * nothing is lost.
 */
export function parseUnifiedDiff(text: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let leftNo = 0;
  let rightNo = 0;
  let inHunk = false;
  let removed: { no: number; text: string }[] = [];
  let added: { no: number; text: string }[] = [];

  const flush = () => {
    const pairs = Math.max(removed.length, added.length);
    for (let index = 0; index < pairs; index += 1) {
      const left = removed[index];
      const right = added[index];
      if (left && right) {
        rows.push({
          kind: "change",
          leftNo: left.no,
          rightNo: right.no,
          left: left.text,
          right: right.text,
        });
      } else if (left) {
        rows.push({
          kind: "del",
          leftNo: left.no,
          rightNo: null,
          left: left.text,
          right: "",
        });
      } else if (right) {
        rows.push({
          kind: "add",
          leftNo: null,
          rightNo: right.no,
          left: "",
          right: right.text,
        });
      }
    }
    removed = [];
    added = [];
  };

  const lines = text.split("\n");
  // A trailing newline terminates the last line; it is not an extra line.
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }

  for (const line of lines) {
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff ")) {
      flush();
      rows.push(metaRow(line));
      inHunk = false;
      continue;
    }
    if (!inHunk && METADATA_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      continue;
    }
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      flush();
      leftNo = Number(hunk[1]);
      rightNo = Number(hunk[3]);
      inHunk = true;
      rows.push(metaRow(line));
      continue;
    }
    if (!inHunk && line.startsWith("@@")) {
      flush();
      rows.push(metaRow(line));
      continue;
    }
    if (line.startsWith("\\")) {
      flush();
      rows.push(metaRow(line));
      continue;
    }

    if (line.startsWith("+")) {
      added.push({ no: rightNo, text: line.slice(1) });
      rightNo += 1;
      continue;
    }
    if (line.startsWith("-")) {
      removed.push({ no: leftNo, text: line.slice(1) });
      leftNo += 1;
      continue;
    }

    flush();
    const body = line.startsWith(" ") ? line.slice(1) : line;
    rows.push({
      kind: "context",
      leftNo,
      rightNo,
      left: body,
      right: body,
    });
    leftNo += 1;
    rightNo += 1;
  }

  flush();
  return rows;
}

function metaRow(text: string): DiffRow {
  return { kind: "meta", leftNo: null, rightNo: null, left: "", right: "", text };
}

export interface DiffStats {
  added: number;
  removed: number;
}

export function diffStats(rows: DiffRow[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "add" || row.kind === "change") {
      added += 1;
    }
    if (row.kind === "del" || row.kind === "change") {
      removed += 1;
    }
  }
  return { added, removed };
}
