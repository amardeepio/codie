import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Message } from "../../lib/protocol";
import { MessageView, type ChatActions } from "./MessageView";

const actions: ChatActions = {
  reveal: () => undefined,
  openUrl: () => undefined,
  retry: () => undefined,
  openSession: () => undefined,
  stopSubagent: () => undefined,
};

function assistant(
  content: Extract<Message, { role: "assistant" }>["content"],
): Message {
  return {
    role: "assistant",
    content,
    api: "test",
    provider: "test",
    model: "test",
    usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 },
    stop_reason: "pending",
    timestamp: 1,
  } as unknown as Message;
}

function render(message: Message): string {
  return renderToStaticMarkup(
    <MessageView
      message={message}
      tools={{}}
      dark
      workspace=""
      actions={actions}
      canRetry={false}
    />,
  );
}

describe("MessageView streaming state", () => {
  it("shows live reasoning instead of a lone caret", () => {
    const html = render(
      assistant([{ type: "thinking", thinking: "Considering options", redacted: false }]),
    );

    expect(html).toContain("Reasoning…");
    expect(html).toContain("thinking is-live");
    expect(html).toContain("Considering options");
    expect(html).not.toContain("stream-cursor");
  });

  it("shows the caret only while answer text streams", () => {
    const html = render(assistant([{ type: "text", text: "The answer is" }]));

    expect(html).toContain("stream-cursor");
    expect(html).not.toContain("thinking is-live");
  });

  it("collapses reasoning once the answer starts", () => {
    const html = render(
      assistant([
        { type: "thinking", thinking: "Considering options", redacted: false },
        { type: "text", text: "The answer is" },
      ]),
    );

    expect(html).toContain("Thought process");
    expect(html).not.toContain("thinking is-live");
  });
});
