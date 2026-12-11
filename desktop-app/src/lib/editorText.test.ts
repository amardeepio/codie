import { describe, expect, it } from "vitest";
import {
  applyEol,
  cleanForSave,
  detectEol,
  detectIndent,
  formatBytes,
  isMarkdownPath,
  languageLabel,
  normalizeEol,
} from "./editorText";

describe("line endings", () => {
  it("detects the dominant ending", () => {
    expect(detectEol("a\nb\nc\n")).toBe("\n");
    expect(detectEol("a\r\nb\r\nc\r\n")).toBe("\r\n");
    expect(detectEol("a\nb\nc\r\n")).toBe("\n");
  });

  it("normalizes to LF and restores CRLF", () => {
    expect(normalizeEol("a\r\nb\rc\n")).toBe("a\nb\nc\n");
    expect(applyEol("a\nb\n", "\r\n")).toBe("a\r\nb\r\n");
    expect(applyEol("a\r\nb\r\n", "\n")).toBe("a\nb\n");
  });
});

describe("indent detection", () => {
  it("resolves nested space indentation to the unit", () => {
    expect(detectIndent("if (x) {\n  a();\n}\n")).toEqual({ tabs: false, width: 2 });
    expect(detectIndent("fn main() {\n    let x = 1;\n        inner();\n}\n")).toEqual({
      tabs: false,
      width: 4,
    });
  });

  it("detects tabs", () => {
    expect(detectIndent("fn main() {\n\tlet x = 1;\n\tif x {\n\t\ty();\n\t}\n}\n")).toEqual({
      tabs: true,
      width: 4,
    });
  });

  it("falls back to two spaces for unindented text", () => {
    expect(detectIndent("hello\nworld\n")).toEqual({ tabs: false, width: 2 });
  });
});

describe("save cleanup", () => {
  it("trims trailing whitespace and keeps one final newline", () => {
    expect(
      cleanForSave("a  \nb\t\nc", {
        trimTrailingWhitespace: true,
        ensureFinalNewline: true,
      }),
    ).toBe("a\nb\nc\n");
  });

  it("leaves content alone when disabled", () => {
    expect(
      cleanForSave("a  \nb", {
        trimTrailingWhitespace: false,
        ensureFinalNewline: false,
      }),
    ).toBe("a  \nb");
  });
});

describe("labels", () => {
  it("names languages and special files", () => {
    expect(languageLabel("src/main.ts")).toBe("TypeScript");
    expect(languageLabel("Dockerfile")).toBe("Dockerfile");
    expect(languageLabel("notes.unknown")).toBe("Plain text");
  });

  it("detects Markdown documents", () => {
    expect(isMarkdownPath("docs/readme.md")).toBe(true);
    expect(isMarkdownPath("notes.MDX")).toBe(true);
    expect(isMarkdownPath("a.markdown")).toBe(true);
    expect(isMarkdownPath("src/main.ts")).toBe(false);
    expect(isMarkdownPath("mdfile")).toBe(false);
  });

  it("formats byte sizes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});
