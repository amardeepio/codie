import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkingIndicator } from "./WorkingIndicator";

function render(phase: "waiting" | "thinking", tools = {}) {
  return renderToStaticMarkup(
    <WorkingIndicator phase={phase} tools={tools} />,
  );
}

describe("WorkingIndicator", () => {
  it("names the phase instead of leaving a bare caret", () => {
    expect(render("waiting")).toContain("Waiting for the model…");
    expect(render("thinking")).toContain("Thinking…");
  });

  it("prefers the running tool name", () => {
    const tools = {
      call_1: {
        id: "call_1",
        name: "bash",
        args: null,
        status: "running" as const,
        output: "",
        details: null,
        durationMs: null,
      },
    };

    expect(render("waiting", tools)).toContain("Running bash…");
  });
});
