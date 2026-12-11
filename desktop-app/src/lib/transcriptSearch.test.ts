import { describe, expect, it } from "vitest";
import type { Message } from "./protocol";
import { searchTranscript } from "./transcriptSearch";
import type { Entry } from "../features/chat/transcript";

function entry(key: number, message: Message): Entry {
  return { key, message };
}

const user: Message = {
  role: "user",
  content: [{ type: "text", text: "Refactor the parser" }],
  timestamp: 1,
};

const assistant: Message = {
  role: "assistant",
  content: [
    { type: "text", text: "The parser now handles UTF-8." },
    { type: "thinking", thinking: "Check parser edge cases", redacted: false },
  ],
  api: "chat",
  provider: "deepseek",
  model: "deepseek-flash",
  usage: {
    input: 10,
    output: 5,
    cache_read: 0,
    cache_write: 0,
    total_tokens: 15,
    cost: {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      total: 0,
      total_from_provider: false,
    },
  },
  stop_reason: "stop",
  timestamp: 2,
};

const toolResult: Message = {
  role: "tool_result",
  tool_call_id: "call-1",
  tool_name: "bash",
  content: [{ type: "text", text: "parser tests passed" }],
  details: { codie_render: { kind: "text", text: "ok" } },
  is_error: false,
  timestamp: 3,
};

describe("searchTranscript", () => {
  it("matches case-insensitively across text and reasoning", () => {
    const matches = searchTranscript([entry(1, user), entry(2, assistant)], {}, "PARSER");
    expect(matches).toHaveLength(2);
    expect(matches[0]?.count).toBe(1);
    expect(matches[1]?.count).toBe(2);
    expect(matches[0]?.snippet.toLowerCase()).toContain("parser");
  });

  it("includes tool calls and live tool output", () => {
    const call: Message = {
      role: "assistant",
      content: [
        {
          type: "tool_call",
          id: "call-1",
          name: "bash",
          arguments: { command: "cargo test parser" },
        },
      ],
      api: "chat",
      provider: "deepseek",
      model: "deepseek-flash",
      usage: assistant.role === "assistant" ? assistant.usage : {
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0,
        total_tokens: 0,
        cost: {
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          total: 0,
          total_from_provider: false,
        },
      },
      stop_reason: "tool_use",
      timestamp: 4,
    };
    const matches = searchTranscript(
      [entry(1, call)],
      {
        "call-1": {
          id: "call-1",
          name: "bash",
          args: { command: "cargo test parser" },
          status: "success",
          output: "parser tests passed",
          details: null,
          progress: null,
          startedAt: null,
          durationMs: 12,
        },
      },
      "cargo test",
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.snippet).toContain("cargo test");
  });

  it("matches persisted tool results", () => {
    const matches = searchTranscript([entry(1, toolResult)], {}, "tests passed");
    expect(matches).toHaveLength(1);
  });

  it("returns no matches for empty or missing queries", () => {
    expect(searchTranscript([entry(1, user)], {}, "   ")).toEqual([]);
    expect(searchTranscript([entry(1, user)], {}, "absent")).toEqual([]);
  });
});
