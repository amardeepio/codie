import { describe, expect, it } from "vitest";
import {
  buildAskPrompt,
  fenceLanguage,
  mentionPath,
  pathReference,
  type EditorSelection,
} from "./editorPrompts";

const selection: EditorSelection = {
  startLine: 10,
  endLine: 12,
  text: "const a = 1;\nconst b = 2;\n",
};

describe("fenceLanguage", () => {
  it("maps known extensions and falls back to the extension", () => {
    expect(fenceLanguage("src/main.rs")).toBe("rust");
    expect(fenceLanguage("src/App.tsx")).toBe("tsx");
    expect(fenceLanguage("Dockerfile")).toBe("dockerfile");
    expect(fenceLanguage("notes.weird")).toBe("weird");
    expect(fenceLanguage("LICENSE")).toBe("");
  });
});

describe("buildAskPrompt", () => {
  it("includes the file, range, and fenced selection", () => {
    const prompt = buildAskPrompt("src/main.ts", selection);
    expect(prompt).toContain("`src/main.ts`");
    expect(prompt).toContain("lines 10-12");
    expect(prompt).toContain("```ts\nconst a = 1;");
    expect(prompt.endsWith("\n\n")).toBe(true);
  });

  it("uses a single line label", () => {
    const prompt = buildAskPrompt("a.py", { ...selection, startLine: 4, endLine: 4 });
    expect(prompt).toContain("line 4");
    expect(prompt).toContain("```python");
  });

  it("falls back to a whole-file prompt without a selection", () => {
    expect(buildAskPrompt("src/main.ts", null)).toBe("Please help me with `src/main.ts`:\n\n");
    expect(buildAskPrompt("src/main.ts", { ...selection, text: "" })).toBe(
      "Please help me with `src/main.ts`:\n\n",
    );
  });

  it("truncates very long selections", () => {
    const prompt = buildAskPrompt("a.ts", { ...selection, text: "x".repeat(9000) });
    expect(prompt).toContain("(truncated)");
  });
});

describe("mentionPath", () => {
  it("quotes paths that need it", () => {
    expect(mentionPath("src/main.ts")).toBe("@src/main.ts");
    expect(mentionPath("my file.ts")).toBe('@"my file.ts"');
    expect(mentionPath("a'b.ts")).toBe('@"a\'b.ts"');
    expect(mentionPath('a"b c.ts')).toBe("@'a\"b c.ts'");
    expect(mentionPath(`a'b"c.ts`)).toBe(`@a'b"c.ts`);
  });
});

describe("pathReference", () => {
  it("adds a line range when text is selected", () => {
    expect(pathReference("src/main.ts", selection)).toBe("src/main.ts:10-12");
    expect(pathReference("src/main.ts", { ...selection, startLine: 3, endLine: 3 })).toBe(
      "src/main.ts:3",
    );
    expect(pathReference("src/main.ts", null)).toBe("src/main.ts");
  });
});
