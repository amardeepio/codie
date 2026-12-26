/** Recency helpers for the sidebar's session history. */

import type { SessionSummary } from "./ipc";

/** Sessions revealed per date group before "Show more". */
export const SESSION_GROUP_PAGE = 8;

const DAY_MS = 86_400_000;

/** When the session last changed: file mtime when available, else creation. */
export function sessionTime(entry: SessionSummary): number {
  const updated = typeof entry.updatedAt === "number" ? entry.updatedAt : 0;
  if (updated > 0) {
    return updated;
  }
  const created = Date.parse(entry.createdAt);
  return Number.isFinite(created) ? created : 0;
}

/** Newest activity first, with creation time as a stable tiebreaker. */
export function sortSessions(entries: SessionSummary[]): SessionSummary[] {
  return [...entries].sort((left, right) => {
    const delta = sessionTime(right) - sessionTime(left);
    if (delta !== 0) {
      return delta;
    }
    return right.createdAt.localeCompare(left.createdAt);
  });
}

/** Compares workspace paths without separators, trailing slashes, or case. */
export function sameWorkspace(left: string, right: string): boolean {
  const normalize = (value: string) =>
    value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalize(left) === normalize(right);
}

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Short age such as "4m ago", "yesterday", or "Nov 21". */
export function sessionAge(entry: SessionSummary, now = Date.now()): string {
  const time = sessionTime(entry);
  if (time <= 0) {
    return "";
  }
  const diff = Math.max(0, now - time);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  if (days === 1) {
    return "yesterday";
  }
  if (days < 7) {
    return `${days}d ago`;
  }
  const date = new Date(time);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  const options: Intl.DateTimeFormatOptions = {
    month: "short",
    day: "numeric",
  };
  if (!sameYear) {
    options.year = "numeric";
  }
  return date.toLocaleDateString(undefined, options);
}

/** Date bucket for a session: Today / Yesterday / 7 days / 30 days / month. */
export function sessionGroupLabel(
  entry: SessionSummary,
  now = Date.now(),
): string {
  const time = sessionTime(entry);
  if (time <= 0) {
    return "Older";
  }
  const days = Math.round((startOfDay(now) - startOfDay(time)) / DAY_MS);
  if (days <= 0) {
    return "Today";
  }
  if (days === 1) {
    return "Yesterday";
  }
  if (days <= 7) {
    return "Previous 7 days";
  }
  if (days <= 30) {
    return "Previous 30 days";
  }
  const date = new Date(time);
  return date.toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

/** Groups sessions into ordered date buckets, newest bucket first. */
export function groupSessions(
  entries: SessionSummary[],
  now = Date.now(),
): Array<[string, SessionSummary[]]> {
  const groups = new Map<string, SessionSummary[]>();
  for (const entry of sortSessions(entries)) {
    const label = sessionGroupLabel(entry, now);
    const group = groups.get(label);
    if (group) {
      group.push(entry);
    } else {
      groups.set(label, [entry]);
    }
  }
  return [...groups.entries()];
}
