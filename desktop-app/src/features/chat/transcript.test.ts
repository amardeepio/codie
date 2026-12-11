import { describe, expect, it } from "vitest";
import type { Content, Message } from "../../lib/protocol";
import { emptyTranscript, transcriptReducer, type Transcript } from "./transcript";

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

function assistant(content: Content[], timestamp: number, stop: "pending" | "stop" = "stop"): Message {
  return {
    role: "assistant",
    content,
    api: "fake",
    provider: "fake",
    model: "fake-1",
    usage,
    stop_reason: stop,
    timestamp,
  };
}

function user(text: string, timestamp: number): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp };
}

function toolResult(
  callId: string,
  text: string,
  timestamp: number,
  isError = false,
): Message {
  return {
    role: "tool_result",
    tool_call_id: callId,
    tool_name: "read",
    content: [{ type: "text", text }],
    details: { lines: 2 },
    is_error: isError,
    duration_ms: 12,
    timestamp,
  };
}

const text = (value: string): Content => ({ type: "text", text: value });
const call = (id: string): Content => ({ type: "tool_call", id, name: "read", arguments: { path: "a.rs" } });

describe("transcriptReducer", () => {
  it("restores history and pairs tool results with calls", () => {
    const messages = [
      user("read it", 1),
      assistant([text("reading"), call("c1")], 2),
      toolResult("c1", "file body", 3),
    ];
    const state = transcriptReducer(emptyTranscript, { type: "history", messages });

    expect(state.entries).toHaveLength(3);
    expect(state.tools.c1).toMatchObject({
      status: "success",
      output: "file body",
      durationMs: 12,
    });
  });

  it("marks a call with no persisted result as cancelled", () => {
    const state = transcriptReducer(emptyTranscript, {
      type: "history",
      messages: [assistant([call("c1")], 1)],
    });
    expect(state.tools.c1?.status).toBe("cancelled");
  });

  it("replaces the streaming assistant message instead of appending", () => {
    let state: Transcript = transcriptReducer(emptyTranscript, {
      type: "agent_event",
      event: { type: "agent_start" },
    });
    state = transcriptReducer(state, {
      type: "agent_event",
      event: { type: "message_start", message: assistant([text("")], 10, "pending") },
    });
    for (const value of ["H", "He", "Hello"]) {
      state = transcriptReducer(state, {
        type: "agent_event",
        event: {
          type: "message_update",
          message: assistant([text(value)], 10, "pending"),
          delta: { type: "text_delta", index: 0, delta: value },
        },
      });
    }

    expect(state.entries).toHaveLength(1);
    expect(state.entries[0].message.role).toBe("assistant");
    expect(state.running).toBe(true);
  });

  it("tracks a tool from queued to running to done", () => {
    let state = transcriptReducer(emptyTranscript, {
      type: "agent_event",
      event: { type: "message_start", message: assistant([call("c1")], 1, "pending") },
    });
    expect(state.tools.c1?.status).toBe("pending");

    state = transcriptReducer(state, {
      type: "agent_event",
      event: {
        type: "tool_execution_start",
        tool_call_id: "c1",
        tool_name: "read",
        args: { path: "a.rs" },
      },
    });
    expect(state.tools.c1?.status).toBe("running");

    state = transcriptReducer(state, {
      type: "agent_event",
      event: {
        type: "tool_execution_update",
        tool_call_id: "c1",
        tool_name: "read",
        args: { path: "a.rs" },
        partial: {
          content: [text("partial")],
          details: {
            subagent: {
              agent: "explore",
              depth: 1,
              session_id: "ses_child",
              turns: 2,
              activity: "grep retry",
            },
          },
        },
      },
    });
    expect(state.tools.c1?.output).toBe("partial");
    expect(state.tools.c1?.progress).toMatchObject({
      subagent: { agent: "explore", turns: 2, activity: "grep retry" },
    });
    expect(state.tools.c1?.startedAt).not.toBeNull();

    state = transcriptReducer(state, {
      type: "agent_event",
      event: {
        type: "tool_execution_end",
        tool_call_id: "c1",
        tool_name: "read",
        result: {
          content: [text("full")],
          details: { codie_render: { kind: "code", text: "x" } },
          is_error: true,
          terminate: false,
          duration_ms: 9,
        },
        is_error: true,
        duration_ms: 9,
      },
    });
    expect(state.tools.c1).toMatchObject({ status: "error", output: "full", durationMs: 9 });
    expect(state.tools.c1?.details).toMatchObject({ codie_render: { kind: "code" } });
  });

  it("cancels active tools when the run settles", () => {
    let state = transcriptReducer(emptyTranscript, {
      type: "agent_event",
      event: {
        type: "tool_execution_start",
        tool_call_id: "c1",
        tool_name: "bash",
        args: { command: "sleep 10" },
      },
    });
    state = transcriptReducer(state, { type: "settled" });
    expect(state.tools.c1?.status).toBe("cancelled");
    expect(state.running).toBe(false);
  });

  it("never clobbers a live transcript with late history", () => {
    let state = transcriptReducer(emptyTranscript, {
      type: "agent_event",
      event: { type: "message_start", message: user("hi", 1) },
    });
    const before = state;
    state = transcriptReducer(state, {
      type: "history",
      messages: [user("old", 0), assistant([text("old")], 1)],
    });
    expect(state).toBe(before);
  });
});
