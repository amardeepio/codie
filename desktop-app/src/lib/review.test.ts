import { describe, expect, it } from "vitest";
import { buildReviewPrompt } from "./review";

describe("buildReviewPrompt", () => {
  it("groups comments by file and line with scope labels", () => {
    const prompt = buildReviewPrompt([
      { scope: "staged", path: "src/b.ts", side: "new", line: 2, text: "second" },
      {
        scope: "unstaged",
        path: "src/a.ts",
        side: "old",
        line: 10,
        text: "first\nwith detail",
      },
    ]);

    expect(prompt).toContain("Please address these code review comments:");
    expect(prompt.indexOf("src/a.ts:10")).toBeLessThan(prompt.indexOf("src/b.ts:2"));
    expect(prompt).toContain("[unstaged] src/a.ts:10 (old line)");
    expect(prompt).toContain("[staged] src/b.ts:2 (new line)");
    expect(prompt).toContain("> first\n> with detail");
  });
});
