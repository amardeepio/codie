import { describe, expect, it } from "vitest";
import { normalizeMathDelimiters } from "./math";

describe("normalizeMathDelimiters", () => {
  it("converts inline and display delimiters", () => {
    expect(normalizeMathDelimiters("a \\(x^2\\) b")).toBe("a $x^2$ b");
    expect(normalizeMathDelimiters("\\[x^2\\]")).toBe("$$\nx^2\n$$");
  });

  it("handles the delimiters in the wild", () => {
    const source = [
      "The function is defined by:",
      "\\[\\zeta(s)=\\frac{1}{1^s}+\\frac{1}{2^s}+\\cdots\\]",
      "Its pole at \\(s=1\\) is simple.",
    ].join("\n");
    expect(normalizeMathDelimiters(source)).toBe(
      [
        "The function is defined by:",
        "$$\n\\zeta(s)=\\frac{1}{1^s}+\\frac{1}{2^s}+\\cdots\n$$",
        "Its pole at $s=1$ is simple.",
      ].join("\n"),
    );
  });

  it("leaves fenced code blocks untouched", () => {
    const source = "```latex\n\\(x\\)\n\\[y\\]\n```\n";
    expect(normalizeMathDelimiters(source)).toBe(source);
  });

  it("leaves inline code spans untouched", () => {
    const source = "use `\\(x\\)` and \\(y\\)";
    expect(normalizeMathDelimiters(source)).toBe("use `\\(x\\)` and $y$");
  });

  it("expands one-line display math", () => {
    expect(normalizeMathDelimiters("$$x = y$$")).toBe("$$\nx = y\n$$");
    expect(normalizeMathDelimiters("  $$x$$  ")).toBe("  $$\nx\n$$");
  });

  it("keeps an unterminated fence intact", () => {
    const source = "```\n\\(x\\)";
    expect(normalizeMathDelimiters(source)).toBe(source);
  });

  it("does not touch ordinary text or escaped dollars", () => {
    const source = "a $1 prize and \\$2 and no math";
    expect(normalizeMathDelimiters(source)).toBe(source);
  });
});
