import type { AgentEvent, Message, RunStatus } from "../../lib/protocol";
import { textOf, toolCallsOf } from "../../lib/protocol";

export type ToolStatus = "pending" | "running" | "success" | "error" | "cancelled";

/** Everything the transcript knows about one tool call. */
export interface ToolState {
  id: string;
  name: string;
  args: unknown;
  status: ToolStatus;
  output: string;
  details: unknown;
  /** Last live progress payload (`partial.details`). */
  progress: unknown;
  /** Wall-clock start, used for elapsed time while a tool runs. */
  startedAt: number | null;
  durationMs: number | null;
}

export interface Entry {
  key: number;
  message: Message;
}

export interface Transcript {
  entries: Entry[];
  tools: Record<string, ToolState>;
  running: boolean;
  lastStatus: RunStatus | null;
}

export const emptyTranscript: Transcript = {
  entries: [],
  tools: {},
  running: false,
  lastStatus: null,
};

export type TranscriptAction =
  | { type: "agent_event"; event: AgentEvent }
  | { type: "history"; messages: Message[] }
  | { type: "settled" }
  | { type: "reset" };

let sequence = 0;

function nextKey(): number {
  sequence += 1;
  return sequence;
}

function lastIndex<K extends Message["role"]>(
  entries: Entry[],
  role: K,
  predicate?: (message: Extract<Message, { role: K }>) => boolean,
): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const message = entries[index].message;
    if (message.role !== role) {
      continue;
    }
    if (predicate && !predicate(message as Extract<Message, { role: K }>)) {
      continue;
    }
    return index;
  }
  return -1;
}

function replaceAt(entries: Entry[], index: number, message: Message): Entry[] {
  const next = entries.slice();
  next[index] = { ...next[index], message };
  return next;
}

/** Appends a message unless one with the same role and timestamp is present. */
function mergeMessage(entries: Entry[], message: Message): Entry[] {
  switch (message.role) {
    case "assistant":
    case "user": {
      const index = lastIndex(
        entries,
        message.role,
        (candidate) => candidate.timestamp === message.timestamp,
      );
      return index === -1 ? [...entries, { key: nextKey(), message }] : replaceAt(entries, index, message);
    }
    case "tool_result": {
      const index = lastIndex(
        entries,
        "tool_result",
        (candidate) => candidate.tool_call_id === message.tool_call_id,
      );
      return index === -1 ? [...entries, { key: nextKey(), message }] : replaceAt(entries, index, message);
    }
    case "system":
      return [...entries, { key: nextKey(), message }];
  }
}

function withTool(
  tools: Record<string, ToolState>,
  id: string,
  update: Partial<Omit<ToolState, "id">>,
): Record<string, ToolState> {
  const existing = tools[id];
  return {
    ...tools,
    [id]: {
      id,
      name: existing?.name ?? "tool",
      args: existing?.args ?? null,
      status: existing?.status ?? "pending",
      output: existing?.output ?? "",
      details: existing?.details ?? null,
      progress: existing?.progress ?? null,
      startedAt: existing?.startedAt ?? null,
      durationMs: existing?.durationMs ?? null,
      ...update,
    },
  };
}

/** Registers tool calls that appeared in a message without downgrading them. */
function registerCalls(tools: Record<string, ToolState>, message: Message): Record<string, ToolState> {
  if (message.role !== "assistant") {
    return tools;
  }
  const calls = toolCallsOf(message.content).filter((call) => !tools[call.id]);
  if (calls.length === 0) {
    return tools;
  }
  // One spread for the whole message: copying the record per call made a
  // message with many tool calls cost a copy per call.
  const next = { ...tools };
  for (const call of calls) {
    next[call.id] = {
      id: call.id,
      name: call.name,
      args: call.arguments,
      status: "pending",
      output: "",
      details: null,
      progress: null,
      startedAt: null,
      durationMs: null,
    };
  }
  return next;
}

function applyResult(
  tools: Record<string, ToolState>,
  callId: string,
  result: {
    tool_name?: string;
    content: Parameters<typeof textOf>[0];
    details?: unknown;
    is_error?: boolean;
    duration_ms?: number | null;
  },
): Record<string, ToolState> {
  const existing = tools[callId];
  return withTool(tools, callId, {
    name: result.tool_name ?? existing?.name ?? "tool",
    status: result.is_error ? "error" : "success",
    output: textOf(result.content),
    details: result.details ?? existing?.details ?? null,
    durationMs: result.duration_ms ?? existing?.durationMs ?? null,
  });
}

/** Indexes a persisted transcript, pairing tool calls with their results. */
export function buildTools(messages: Message[]): Record<string, ToolState> {
  let tools: Record<string, ToolState> = {};
  for (const message of messages) {
    if (message.role === "assistant") {
      tools = registerCalls(tools, message);
    } else if (message.role === "tool_result") {
      tools = applyResult(tools, message.tool_call_id, {
        tool_name: message.tool_name,
        content: message.content,
        details: message.details,
        is_error: message.is_error,
        duration_ms: message.duration_ms,
      });
    }
  }
  // A persisted transcript has settled; anything still pending was abandoned.
  for (const [id, tool] of Object.entries(tools)) {
    if (tool.status === "pending" || tool.status === "running") {
      tools[id] = { ...tool, status: "cancelled" };
    }
  }
  return tools;
}

export function transcriptReducer(state: Transcript, action: TranscriptAction): Transcript {
  switch (action.type) {
    case "reset":
      return emptyTranscript;
    case "settled":
      return {
        ...state,
        running: false,
        tools: cancelActiveTools(state.tools),
      };
    case "history": {
      // Live events win: only restore history into an empty transcript.
      if (state.entries.length > 0 || state.running) {
        return state;
      }
      const entries = action.messages.map((message) => ({ key: nextKey(), message }));
      return {
        entries,
        tools: buildTools(action.messages),
        running: false,
        lastStatus: null,
      };
    }
    case "agent_event": {
      const event = action.event;
      switch (event.type) {
        case "agent_start":
          return { ...state, running: true, lastStatus: null };
        case "turn_start":
          return state;
        case "message_start": {
          const message = event.message;
          return {
            ...state,
            entries: [...state.entries, { key: nextKey(), message }],
            tools: registerCalls(state.tools, message),
          };
        }
        case "message_update": {
          const message = event.message;
          return {
            ...state,
            entries: mergeMessage(state.entries, message),
            tools: registerCalls(state.tools, message),
          };
        }
        case "message_end": {
          const message = event.message;
          const tools =
            message.role === "tool_result"
              ? applyResult(state.tools, message.tool_call_id, {
                  tool_name: message.tool_name,
                  content: message.content,
                  details: message.details,
                  is_error: message.is_error,
                  duration_ms: message.duration_ms,
                })
              : registerCalls(state.tools, message);
          return { ...state, entries: mergeMessage(state.entries, message), tools };
        }
        case "tool_execution_start":
          return {
            ...state,
            tools: withTool(state.tools, event.tool_call_id, {
              name: event.tool_name,
              args: event.args,
              status: "running",
              startedAt: Date.now(),
            }),
          };
        case "tool_execution_update": {
          const partial = textOf(event.partial.content);
          const details = event.partial.details ?? null;
          const existing = state.tools[event.tool_call_id];
          if (!partial && !details && existing) {
            return state;
          }
          return {
            ...state,
            tools: withTool(state.tools, event.tool_call_id, {
              name: event.tool_name,
              args: event.args,
              status: "running",
              output: partial || existing?.output || "",
              progress: details ?? existing?.progress ?? null,
            }),
          };
        }
        case "tool_execution_end":
          return {
            ...state,
            tools: applyResult(state.tools, event.tool_call_id, {
              tool_name: event.tool_name,
              content: event.result.content,
              details: event.result.details,
              is_error: event.is_error,
              duration_ms: event.duration_ms ?? event.result.duration_ms,
            }),
          };
        case "agent_end":
          return {
            ...state,
            running: false,
            lastStatus: event.status ?? "completed",
            tools: cancelActiveTools(state.tools),
          };
        default:
          return state;
      }
    }
  }
}

function cancelActiveTools(tools: Record<string, ToolState>): Record<string, ToolState> {
  let changed = false;
  const next: Record<string, ToolState> = {};
  for (const [id, tool] of Object.entries(tools)) {
    if (tool.status === "pending" || tool.status === "running") {
      next[id] = { ...tool, status: "cancelled" };
      changed = true;
    } else {
      next[id] = tool;
    }
  }
  return changed ? next : tools;
}
