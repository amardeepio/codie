import { describe, expect, it } from "vitest";
import { diffStats, parseUnifiedDiff } from "./diff";

const DIFF = `--- a/src/lib.rs
+++ b/src/lib.rs
@@ -1,3 +1,4 @@
 fn main() {
-    old();
+    new();
+    more();
 }
`;

describe("parseUnifiedDiff", () => {
  it("keeps hunk line numbers on both sides", () => {
    const rows = parseUnifiedDiff(DIFF);
    const context = rows.find((row) => row.kind === "context" && row.left === "fn main() {");
    expect(context).toMatchObject({ leftNo: 1, rightNo: 1 });
  });

  it("pairs a removal with its addition on one row", () => {
    const rows = parseUnifiedDiff(DIFF);
    const change = rows.find((row) => row.kind === "change");

    expect(change).toMatchObject({
      leftNo: 2,
      rightNo: 2,
      left: "    old();",
      right: "    new();",
    });
  });

  it("keeps unmatched additions and removals as their own rows", () => {
    const rows = parseUnifiedDiff(DIFF);
    const added = rows.filter((row) => row.kind === "add");
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ rightNo: 3, right: "    more();", left: "" });
  });

  it("leaves surplus removals on the left", () => {
    const rows = parseUnifiedDiff(
      ["@@ -1,2 +1,1 @@", "-one", "-two", "+three"].join("\n"),
    );
    const change = rows.find((row) => row.kind === "change");
    const del = rows.find((row) => row.kind === "del");

    expect(change).toMatchObject({ leftNo: 1, rightNo: 1, left: "one", right: "three" });
    expect(del).toMatchObject({ leftNo: 2, rightNo: null, left: "two" });
  });

  it("counts changed lines", () => {
    expect(diffStats(parseUnifiedDiff(DIFF))).toEqual({ added: 2, removed: 1 });
  });

  it("does not add a row for the trailing newline", () => {
    const rows = parseUnifiedDiff(["@@ -1 +1 @@", "-a", "+b", ""].join("\n"));
    expect(rows.at(-1)).toMatchObject({ kind: "change", left: "a", right: "b" });
  });

  it("skips git metadata headers outside hunks", () => {
    const rows = parseUnifiedDiff(
      [
        "diff --git a/old.txt b/new.txt",
        "index 1234567..89abcde 100644",
        "similarity index 90%",
        "rename from old.txt",
        "rename to new.txt",
        "--- a/old.txt",
        "+++ b/new.txt",
        "@@ -1 +1 @@",
        "-old",
        "+new",
      ].join("\n"),
    );
    const rendered = rows
      .map((row) => row.text ?? `${row.left ?? ""}${row.right ?? ""}`)
      .join("\n");
    expect(rendered).not.toContain("index ");
    expect(rendered).not.toContain("similarity index");
    expect(rendered).not.toContain("rename from");
    expect(rendered).toContain("new.txt");
  });
});
