import { describe, expect, it } from "vitest";
import type { Content, Message } from "../../lib/protocol";
import type { Entry } from "./transcript";
import {
  conversationEntries,
  exportFileName,
  hasExportableMessages,
  transcriptToMarkdown,
} from "./export";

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

function user(content: Content[]): Message {
  return { role: "user", content, timestamp: 1 };
}

const text = (value: string): Content => ({ type: "text", text: value });

const meta = {
  sessionId: "abcdef1234567890",
  workspace: "/tmp/project",
  exportedAt: Date.UTC(2026, 11, 11, 9, 30),
};

describe("chat markdown export", () => {
  it("writes metadata and both speakers", () => {
    const markdown = transcriptToMarkdown(
      [
        entry(user([text("How does the bridge work?")]), 1),
        entry(assistant([text("It streams records over a channel.")]), 2),
      ],
      meta,
    );

    expect(markdown).toContain("# Codie chat");
    expect(markdown).toContain("**Session:** abcdef1234567890");
    expect(markdown).toContain("**Directory:** `/tmp/project`");
    expect(markdown).toContain("**Exported:** 2026-12-11T09:30:00.000Z");
    expect(markdown).toContain("**Messages:** 2");
    expect(markdown).toContain("## You");
    expect(markdown).toContain("How does the bridge work?");
    expect(markdown).toContain("## Codie");
    expect(markdown).toContain("It streams records over a channel.");
  });

  it("leaves thinking, tool calls, and tool results out", () => {
    const messages = [
      entry(user([text("Inspect the repo")]), 1),
      entry(
        assistant([
          { type: "thinking", thinking: "I should look at the files", redacted: false },
          { type: "tool_call", id: "call-1", name: "read", arguments: { path: "a.rs" } },
          text("The bridge lives in `bridge.rs`."),
        ]),
        2,
      ),
      entry(
        {
          role: "tool_result",
          tool_call_id: "call-1",
          tool_name: "read",
          content: [text("secret tool output")],
          is_error: false,
          timestamp: 1,
        },
        3,
      ),
      entry(
        {
          role: "system",
          content: "system prompt",
          timestamp: 1,
        },
        4,
      ),
    ];

    const markdown = transcriptToMarkdown(messages, meta);

    expect(markdown).toContain("The bridge lives in `bridge.rs`.");
    expect(markdown).not.toContain("I should look at the files");
    expect(markdown).not.toContain("call-1");
    expect(markdown).not.toContain("secret tool output");
    expect(markdown).not.toContain("system prompt");
  });

  it("keeps image-only user turns as a placeholder", () => {
    const markdown = transcriptToMarkdown(
      [
        entry(
          user([
            { type: "image", data: "AAAA", mime_type: "image/png" },
            { type: "image", data: "BBBB", mime_type: "image/png" },
          ]),
        ),
      ],
      meta,
    );

    expect(markdown).toContain("## You");
    expect(markdown).toContain("[2 images not included]");
  });

  it("skips assistant turns that only contain reasoning", () => {
    const messages = [
      entry(user([text("Hi")]), 1),
      entry(
        assistant([{ type: "thinking", thinking: "pondering", redacted: false }]),
        2,
      ),
    ];

    expect(hasExportableMessages(messages)).toBe(true);
    expect(conversationEntries(messages)).toHaveLength(1);
    expect(transcriptToMarkdown(messages, meta)).not.toContain("pondering");
  });

  it("reports an empty chat", () => {
    const messages = [
      entry(
        {
          role: "system",
          content: "only a system prompt",
          timestamp: 1,
        },
      ),
    ];

    expect(hasExportableMessages(messages)).toBe(false);
    expect(conversationEntries(messages)).toHaveLength(0);
  });

  it("derives a stable file name", () => {
    expect(exportFileName("abcdef1234567890", "md")).toBe("codie-abcdef12.md");
    expect(exportFileName(null, "md")).toBe("codie-session.md");
  });
});
