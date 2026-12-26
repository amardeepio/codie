import { describe, expect, it } from "vitest";
import type { SessionSummary } from "./ipc";
import {
  groupSessions,
  sameWorkspace,
  sessionAge,
  sessionGroupLabel,
  sessionTime,
  sortSessions,
} from "./sessionHistory";

const NOW = new Date(2026, 11, 13, 12, 0, 0).getTime();
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function entry(
  id: string,
  updatedAt: number,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    name: null,
    cwd: "/tmp/project",
    path: `/tmp/project/${id}.jsonl`,
    createdAt: new Date(updatedAt).toISOString(),
    updatedAt,
    messages: 1,
    parentSession: null,
    firstUser: id,
    lastUser: null,
    ...extra,
  };
}

describe("session history", () => {
  it("prefers the file mtime and falls back to creation time", () => {
    const summary = entry("a", NOW);
    expect(sessionTime(summary)).toBe(NOW);
    expect(sessionTime({ ...summary, updatedAt: 0 })).toBe(NOW);
    expect(
      sessionTime({ ...summary, updatedAt: 0, createdAt: "not-a-date" }),
    ).toBe(0);
  });

  it("sorts by latest activity without mutating the input", () => {
    const entries = [
      entry("old", NOW - 3 * DAY),
      entry("new", NOW - MINUTE),
      entry("mid", NOW - HOUR),
    ];
    const sorted = sortSessions(entries);
    expect(sorted.map((item) => item.id)).toEqual(["new", "mid", "old"]);
    expect(entries.map((item) => item.id)).toEqual(["old", "new", "mid"]);
  });

  it("compares workspace paths loosely", () => {
    expect(sameWorkspace("/tmp/project/", "/tmp/project")).toBe(true);
    expect(sameWorkspace("C:\\work\\app", "c:/work/app")).toBe(true);
    expect(sameWorkspace("/tmp/project", "/tmp/other")).toBe(false);
  });

  it("renders short ages", () => {
    expect(sessionAge(entry("a", NOW - 20_000), NOW)).toBe("just now");
    expect(sessionAge(entry("a", NOW - 5 * MINUTE), NOW)).toBe("5m ago");
    expect(sessionAge(entry("a", NOW - 3 * HOUR), NOW)).toBe("3h ago");
    expect(sessionAge(entry("a", NOW - 26 * HOUR), NOW)).toBe("yesterday");
    expect(sessionAge(entry("a", NOW - 3 * DAY), NOW)).toBe("3d ago");
    const old = NOW - 45 * DAY;
    expect(sessionAge(entry("a", old), NOW)).toBe(
      new Date(old).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      }),
    );
  });

  it("buckets sessions by recency", () => {
    expect(sessionGroupLabel(entry("a", NOW - HOUR), NOW)).toBe("Today");
    expect(sessionGroupLabel(entry("a", NOW - 26 * HOUR), NOW)).toBe(
      "Yesterday",
    );
    expect(sessionGroupLabel(entry("a", NOW - 4 * DAY), NOW)).toBe(
      "Previous 7 days",
    );
    expect(sessionGroupLabel(entry("a", NOW - 12 * DAY), NOW)).toBe(
      "Previous 30 days",
    );
    const old = NOW - 45 * DAY;
    expect(sessionGroupLabel(entry("a", old), NOW)).toBe(
      new Date(old).toLocaleDateString(undefined, {
        month: "long",
        year: "numeric",
      }),
    );
  });

  it("groups in recency order with newest entries first", () => {
    const groups = groupSessions(
      [
        entry("older", NOW - 4 * DAY),
        entry("today-old", NOW - 2 * HOUR),
        entry("today-new", NOW - MINUTE),
        entry("yesterday", NOW - 26 * HOUR),
      ],
      NOW,
    );
    expect(groups.map(([label]) => label)).toEqual([
      "Today",
      "Yesterday",
      "Previous 7 days",
    ]);
    expect(groups[0][1].map((item) => item.id)).toEqual([
      "today-new",
      "today-old",
    ]);
  });
});
