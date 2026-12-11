import type { ChangeScope } from "./ipc";

export interface ReviewComment {
  scope: ChangeScope;
  path: string;
  side: "old" | "new";
  line: number;
  text: string;
}

/** Identity of one anchored comment: scope, file, side, and line. */
export function commentKey(
  comment: Pick<ReviewComment, "scope" | "path" | "side" | "line">,
): string {
  return `${comment.scope}\u0000${comment.path}\u0000${comment.side}\u0000${comment.line}`;
}

/** Formats every review comment into one prompt for the agent. */
export function buildReviewPrompt(comments: ReviewComment[]): string {
  const sorted = [...comments].sort(
    (left, right) =>
      left.path.localeCompare(right.path) ||
      left.line - right.line ||
      left.side.localeCompare(right.side) ||
      left.scope.localeCompare(right.scope),
  );
  const lines = ["Please address these code review comments:", ""];
  for (const comment of sorted) {
    lines.push(
      `[${comment.scope}] ${comment.path}:${comment.line} (${comment.side === "old" ? "old" : "new"} line)`,
    );
    for (const line of comment.text.split(/\r?\n/)) {
      lines.push(`> ${line}`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}
