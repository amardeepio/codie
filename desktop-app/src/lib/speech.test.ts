import { describe, expect, it } from "vitest";
import { speechText } from "./speech";

describe("speechText", () => {
  it("drops fenced code and images", () => {
    expect(
      speechText("Before\n```ts\nconst x = 1;\n```\nAfter ![chart](chart.png)"),
    ).toBe("Before\n\nAfter");
  });

  it("keeps link labels and inline code text", () => {
    expect(speechText("See [the docs](https://example.com) and `cargo test`.")).toBe(
      "See the docs and cargo test.",
    );
  });

  it("removes headings, bullets, emphasis, and rules", () => {
    const markdown = [
      "## Summary",
      "",
      "**Important:** this _matters_.",
      "",
      "- first",
      "- second",
      "",
      "---",
    ].join("\n");
    expect(speechText(markdown)).toBe(
      "Summary\n\nImportant: this matters.\n\nfirst\nsecond",
    );
  });

  it("strips math and bare urls", () => {
    expect(speechText("Energy $E=mc^2$ and <https://example.com>")).toBe("Energy and");
  });

  it("returns an empty string for non-speech content", () => {
    expect(speechText("```\nonly code\n```")).toBe("");
  });
});
