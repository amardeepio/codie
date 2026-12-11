import { describe, expect, it } from "vitest";
import { commentKey, type ReviewComment } from "./review";
import {
  clearReviewComments,
  getReviewComments,
  removeReviewComment,
  setReviewComment,
  subscribeReviewComments,
} from "./reviewStore";

const base: ReviewComment = {
  scope: "unstaged",
  path: "src/main.ts",
  side: "new",
  line: 10,
  text: "Guard the null case",
};

describe("review store", () => {
  it("adds, replaces, and removes comments by anchor", () => {
    setReviewComment("/work/a", base);
    setReviewComment("/work/a", { ...base, line: 12, text: "Second" });
    expect(getReviewComments("/work/a")).toHaveLength(2);

    setReviewComment("/work/a", { ...base, text: "Updated" });
    expect(getReviewComments("/work/a")).toHaveLength(2);
    expect(getReviewComments("/work/a").find((c) => c.line === 10)?.text).toBe("Updated");

    removeReviewComment("/work/a", { ...base, line: 12 });
    expect(getReviewComments("/work/a")).toHaveLength(1);

    setReviewComment("/work/a", { ...base, text: "   " });
    expect(getReviewComments("/work/a")).toEqual([]);

    clearReviewComments("/work/a");
    expect(getReviewComments("/work/a")).toEqual([]);
  });

  it("keeps workspaces separate and notifies subscribers", () => {
    let calls = 0;
    const unsubscribe = subscribeReviewComments("/work/b", () => {
      calls += 1;
    });
    setReviewComment("/work/b", base);
    expect(calls).toBe(1);
    expect(getReviewComments("/work/c")).toEqual([]);

    clearReviewComments("/work/b");
    expect(calls).toBe(2);
    unsubscribe();
    setReviewComment("/work/b", base);
    expect(calls).toBe(2);
    clearReviewComments("/work/b");
  });

  it("keys comments by scope, path, side, and line", () => {
    expect(commentKey(base)).toBe(
      commentKey({ scope: base.scope, path: base.path, side: base.side, line: base.line }),
    );
    expect(commentKey(base)).not.toBe(commentKey({ ...base, line: 11 }));
    expect(commentKey(base)).not.toBe(commentKey({ ...base, scope: "staged" }));
    expect(commentKey(base)).not.toBe(commentKey({ ...base, side: "old" }));
  });
});
