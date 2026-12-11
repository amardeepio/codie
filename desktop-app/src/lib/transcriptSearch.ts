import type { Message } from "./protocol";
import { textOf, thinkingOf, toolCallsOf } from "./protocol";
import type { Entry, ToolState } from "../features/chat/transcript";

export interface SearchMatch {
  /** Position in `transcript.entries`. */
  index: number;
  /** Stable transcript key. */
  key: number;
  /** First match with a little surrounding context. */
  snippet: string;
  /** Total matches within the entry. */
  count: number;
}

const SNIPPET_RADIUS = 48;

function safeString(value: unknown, depth = 0): string {
  if (depth > 3) {
    return "";
  }
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => safeString(item, depth + 1)).join(" ");
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => `${key} ${safeString(item, depth + 1)}`)
      .join(" ");
  }
  return "";
}

function messageText(message: Message): string {
  switch (message.role) {
    case "system":
      return message.content;
    case "user":
      return textOf(message.content);
    case "assistant": {
      const calls = toolCallsOf(message.content)
        .map((call) => `${call.name} ${safeString(call.arguments)}`)
        .join(" ");
      return [textOf(message.content), thinkingOf(message.content), calls, message.error_message ?? ""]
        .filter(Boolean)
        .join("\n");
    }
    case "tool_result":
      return [
        message.tool_name,
        textOf(message.content),
        safeString(message.details),
        message.is_error ? "error" : "",
      ]
        .filter(Boolean)
        .join("\n");
  }
}

/** Plain text for one transcript entry, including its tool output. */
export function entryText(entry: Entry, tools: Record<string, ToolState>): string {
  const parts = [messageText(entry.message)];
  for (const call of toolCallsOfContent(entry.message)) {
    const tool = tools[call.id];
    if (tool) {
      parts.push(tool.name, safeString(tool.args), tool.output);
    }
  }
  return parts.filter(Boolean).join("\n");
}

function toolCallsOfContent(message: Message) {
  return message.role === "assistant" ? toolCallsOf(message.content) : [];
}

function snippetAround(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(text.length, at + length + SNIPPET_RADIUS);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

/** Case-insensitive search across the visible transcript. */
export function searchTranscript(
  entries: Entry[],
  tools: Record<string, ToolState>,
  query: string,
): SearchMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [];
  }
  const matches: SearchMatch[] = [];
  entries.forEach((entry, index) => {
    const text = entryText(entry, tools);
    if (!text) {
      return;
    }
    const haystack = text.toLowerCase();
    let count = 0;
    let first = -1;
    let at = haystack.indexOf(needle);
    while (at !== -1 && count < 1000) {
      if (first === -1) {
        first = at;
      }
      count += 1;
      at = haystack.indexOf(needle, at + needle.length);
    }
    if (first === -1) {
      return;
    }
    matches.push({
      index,
      key: entry.key,
      snippet: snippetAround(text, first, needle.length),
      count,
    });
  });
  return matches;
}
