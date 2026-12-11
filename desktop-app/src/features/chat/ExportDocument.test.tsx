import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Content, Message } from "../../lib/protocol";
import { ExportDocument } from "./ExportDocument";
import type { Entry } from "./transcript";

const usage = {
  input: 1,
  output: 1,
  cache_read: 0,
  cache_write: 0,
  total_tokens: 2,
  cost: {
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    total: 0,
    total_from_provider: false,
  },
};

function entry(message: Message, key = 1): Entry {
  return { key, message };
}

function assistant(content: Content[]): Message {
  return {
    role: "assistant",
    content,
    api: "fake",
    provider: "fake",
    model: "fake-1",
    usage,
    stop_reason: "stop",
    timestamp: 1,
  };
}

const user = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
  timestamp: 1,
});

const meta = { sessionId: "abcdef1234567890", workspace: "/tmp/project" };

describe("ExportDocument", () => {
  it("renders both speakers and the session metadata", () => {
    const html = renderToStaticMarkup(
      <ExportDocument
        entries={[
          entry(user("Explain the bridge"), 1),
          entry(assistant([{ type: "text", text: "It streams **records**." }]), 2),
        ]}
        meta={meta}
      />,
    );

    expect(html).toContain("print-document");
    expect(html).toContain("abcdef1234567890");
    expect(html).toContain("/tmp/project");
    expect(html).toContain("Explain the bridge");
    expect(html).toContain("It streams <strong>records</strong>.");
    expect(html).toContain("print-role");
  });

  it("leaves reasoning and tool output out of the print document", () => {
    const html = renderToStaticMarkup(
      <ExportDocument
        entries={[
          entry(user("Inspect"), 1),
          entry(
            assistant([
              { type: "thinking", thinking: "private reasoning", redacted: false },
              { type: "tool_call", id: "call-1", name: "read", arguments: { path: "a.rs" } },
              { type: "text", text: "The answer." },
            ]),
            2,
          ),
          entry(
            {
              role: "tool_result",
              tool_call_id: "call-1",
              tool_name: "read",
              content: [{ type: "text", text: "tool output" }],
              is_error: false,
              timestamp: 1,
            },
            3,
          ),
        ]}
        meta={meta}
      />,
    );

    expect(html).toContain("The answer.");
    expect(html).not.toContain("private reasoning");
    expect(html).not.toContain("tool output");
  });
});
