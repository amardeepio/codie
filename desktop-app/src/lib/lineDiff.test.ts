import { describe, expect, it } from "vitest";
import { buildFilePatch, lineChangeMarkers } from "./lineDiff";

describe("lineChangeMarkers", () => {
  it("returns nothing for identical text", () => {
    expect(lineChangeMarkers("a\nb\n", "a\nb\n")).toEqual([]);
  });

  it("marks added lines", () => {
    expect(lineChangeMarkers("a\nb\n", "a\nx\nb\n")).toEqual([{ line: 2, kind: "added" }]);
  });

  it("marks replaced lines as modified", () => {
    expect(lineChangeMarkers("a\nb\nc\n", "a\nB\nc\n")).toEqual([
      { line: 2, kind: "modified" },
    ]);
  });

  it("marks pure deletions at the line where they happened", () => {
    expect(lineChangeMarkers("a\nb\nc\n", "a\nc\n")).toEqual([{ line: 2, kind: "deleted" }]);
    expect(lineChangeMarkers("a\nb\n", "a\n")).toEqual([{ line: 2, kind: "deleted" }]);
  });

  it("marks a whole new file as added", () => {
    expect(lineChangeMarkers("", "a\nb\n")).toEqual([
      { line: 1, kind: "added" },
      { line: 2, kind: "added" },
    ]);
  });

  it("skips very large documents", () => {
    const big = `${"x\n".repeat(7000)}`;
    expect(lineChangeMarkers(big, `${big}y\n`)).toEqual([]);
  });
});

describe("buildFilePatch", () => {
  it("produces a unified patch with headers and a hunk", () => {
    const patch = buildFilePatch("src/main.ts", "a\nb\n", "a\nB\n");
    expect(patch).toContain("--- a/src/main.ts");
    expect(patch).toContain("+++ b/src/main.ts");
    expect(patch).toContain("@@");
    expect(patch).toContain("-b");
    expect(patch).toContain("+B");
  });

  it("has no hunks when nothing changed", () => {
    expect(buildFilePatch("src/main.ts", "a\n", "a\n")).not.toContain("@@");
  });
});
