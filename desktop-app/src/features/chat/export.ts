import type { Message } from "../../lib/protocol";
import { textOf } from "../../lib/protocol";
import type { Entry } from "./transcript";

/** Metadata written at the top of an exported chat. */
export interface ExportMeta {
  sessionId: string | null;
  workspace: string;
  /** Wall-clock export time; defaults to now. */
  exportedAt?: number;
}

/** Images are referenced, never inlined: base64 payloads would swamp a file. */
export function imageCountOf(message: Message): number {
  if (message.role !== "user") {
    return 0;
  }
  return message.content.filter((block) => block.type === "image").length;
}

/** True when a message carries something a reader would see in the chat. */
export function isExportableMessage(message: Message): boolean {
  if (message.role === "user") {
    return message.content.length > 0;
  }
  if (message.role === "assistant") {
    return textOf(message.content).trim().length > 0;
  }
  // System prompts and tool results are internal bookkeeping.
  return false;
}

/** The conversation as shown in the chat, without thinking or tool payloads. */
export function conversationEntries(entries: Entry[]): Entry[] {
  return entries.filter((entry) => isExportableMessage(entry.message));
}

export function hasExportableMessages(entries: Entry[]): boolean {
  return entries.some((entry) => isExportableMessage(entry.message));
}

export function exportFileName(sessionId: string | null, extension: string): string {
  const suffix = sessionId ? sessionId.slice(0, 8) : "session";
  return `codie-${suffix}.${extension}`;
}

/**
 * Renders the current chat as Markdown.
 *
 * Only user and assistant text is included. Assistant text is already Markdown,
 * so it is emitted verbatim; thinking, tool calls, and tool results stay out of
 * the document because they are internal to the run.
 */
export function transcriptToMarkdown(entries: Entry[], meta: ExportMeta): string {
  const messages = conversationEntries(entries).map((entry) => entry.message);
  const exportedAt = new Date(meta.exportedAt ?? Date.now());
  const lines = [
    "# Codie chat",
    "",
    `- **Session:** ${meta.sessionId ?? "ephemeral"}`,
    `- **Directory:** \`${meta.workspace || "unknown"}\``,
    `- **Exported:** ${exportedAt.toISOString()}`,
    `- **Messages:** ${messages.length}`,
    "",
    "---",
    "",
  ];

  for (const message of messages) {
    if (message.role === "user") {
      const text = textOf(message.content).trim();
      const images = imageCountOf(message);
      lines.push("## You", "");
      if (text) {
        lines.push(text, "");
      }
      if (images > 0) {
        lines.push(`_[${images} image${images === 1 ? "" : "s"} not included]_`, "");
      }
      continue;
    }
    if (message.role === "assistant") {
      const text = textOf(message.content).trim();
      if (!text) {
        continue;
      }
      lines.push("## Codie", "", text, "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
