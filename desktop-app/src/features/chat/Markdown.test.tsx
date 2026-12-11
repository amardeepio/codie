import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";

function render(content: string): string {
  return renderToStaticMarkup(
    <Markdown content={content} dark streaming={false} workspace="" />,
  );
}

describe("Markdown math", () => {
  it("renders inline and display math with KaTeX", () => {
    const html = render(
      [
        "The function is defined by:",
        "",
        "\\[\\zeta(s)=\\frac{1}{1^s}+\\frac{1}{2^s}+\\cdots\\]",
        "",
        "The pole at \\(s=1\\) is simple, unlike \\(\\pi(x)\\).",
      ].join("\n"),
    );

    // KaTeX keeps the source TeX in a MathML annotation for accessibility, so
    // assert on the delimiters and rendered markup instead of the raw TeX.
    expect(html).not.toContain("\\(");
    expect(html).not.toContain("\\[");
    expect(html).toContain('class="katex"');
    expect(html).toContain("katex-display");
  });

  it("keeps code blocks literal", () => {
    const html = render(
      ['```bash', 'echo "\\(not math\\)"', "```", "", "Use `\\(x\\)` literally."].join(
        "\n",
      ),
    );

    expect(html).toContain("echo &quot;\\(not math\\)&quot;");
    expect(html).toContain("\\(x\\)");
    expect(html).not.toContain('class="katex"');
  });
});
