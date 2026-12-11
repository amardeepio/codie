import { createTwoFilesPatch, diffLines } from "diff";

export type LineChange = "added" | "modified" | "deleted";

export interface LineChangeMarker {
  /** Line number in the new document, 1-based. */
  line: number;
  kind: LineChange;
}

/** Diffing larger files on every keystroke is too slow, so skip them. */
const MAX_LINES = 6000;

function countLines(value: string): number {
  if (!value) {
    return 0;
  }
  const parts = value.split("\n");
  if (parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts.length;
}

/**
 * Per-line change markers for the editor gutter, comparing the new document
 * against a baseline (HEAD or the last saved content). Removed lines mark the
 * new line where the deletion happened; a removal immediately followed by an
 * insertion marks the inserted lines as modified.
 */
export function lineChangeMarkers(oldText: string, newText: string): LineChangeMarker[] {
  if (countLines(oldText) > MAX_LINES || countLines(newText) > MAX_LINES) {
    return [];
  }
  const markers = new Map<number, LineChange>();
  let newLine = 1;
  let pendingRemovals = 0;
  let deletedAt = 0;
  for (const part of diffLines(oldText, newText)) {
    const lines = countLines(part.value);
    if (part.removed) {
      pendingRemovals += lines;
      if (!deletedAt) {
        deletedAt = newLine;
      }
      continue;
    }
    if (part.added) {
      const kind: LineChange = pendingRemovals > 0 ? "modified" : "added";
      for (let index = 0; index < lines; index += 1) {
        markers.set(newLine + index, kind);
      }
      newLine += lines;
      pendingRemovals = 0;
      deletedAt = 0;
      continue;
    }
    if (pendingRemovals > 0) {
      markers.set(deletedAt, "deleted");
      pendingRemovals = 0;
      deletedAt = 0;
    }
    newLine += lines;
  }
  if (pendingRemovals > 0) {
    markers.set(Math.min(deletedAt, Math.max(1, newLine)), "deleted");
  }
  return [...markers.entries()]
    .map(([line, kind]) => ({ line, kind }))
    .sort((left, right) => left.line - right.line);
}

/** Unified patch text the diff view can render. */
export function buildFilePatch(
  path: string,
  oldText: string,
  newText: string,
  oldLabel = "HEAD",
  newLabel = "working tree",
): string {
  return createTwoFilesPatch(
    `a/${path}`,
    `b/${path}`,
    oldText,
    newText,
    oldLabel,
    newLabel,
    { context: 3 },
  );
}
