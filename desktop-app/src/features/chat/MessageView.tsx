import { memo, useEffect, useRef, useState } from "react";
import { CopyButton } from "../../components/CopyButton";
import { Icon } from "../../components/icons";
import { WorkspaceImage } from "../../components/WorkspaceImage";
import type { Content, Message } from "../../lib/protocol";
import { textOf, thinkingOf, toolCallsOf } from "../../lib/protocol";
import { toggleSpeech, useSpeech } from "../../lib/speech";
import { Markdown } from "./Markdown";
import { SubagentCard, SubagentResultCard } from "./SubagentCard";
import { ToolCard, ToolResultCard } from "./ToolCard";
import type { ToolState } from "./transcript";

export interface ChatActions {
  reveal: (path: string) => void;
  openUrl: (url: string) => void;
  retry: () => void;
  openSession: (sessionId: string) => void;
  stopSubagent: (callId: string) => void;
}

interface MessageViewProps {
  message: Message;
  tools: Record<string, ToolState>;
  dark: boolean;
  workspace: string;
  actions: ChatActions;
  canRetry: boolean;
  collapseEpoch?: number;
  /** Stable transcript entry key, used to track read-aloud playback. */
  speechId?: number;
}

function imagesOf(content: Content[]) {
  return content.filter((block): block is Extract<Content, { type: "image" }> => block.type === "image");
}

function UserEntry({ message }: { message: Extract<Message, { role: "user" }> }) {
  const text = textOf(message.content);
  const images = imagesOf(message.content);
  return (
    <article className="entry entry-user">
      {text ? <div className="user-bubble">{text}</div> : null}
      {images.map((image, index) => (
        <img
          key={`${message.timestamp}-${index}`}
          className="user-image"
          src={`data:${image.mime_type};base64,${image.data}`}
          alt="attached"
        />
      ))}
      {text ? (
        <div className="entry-actions entry-actions-user">
          <CopyButton text={text} />
        </div>
      ) : null}
    </article>
  );
}

/** Reasoning is shown live while it streams, then collapses once the answer
 * starts (or the turn ends) so it does not dominate the transcript. */
function ThinkingBlock({
  text,
  live,
  collapseEpoch = 0,
}: {
  text: string;
  live: boolean;
  collapseEpoch?: number;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(live);
  useEffect(() => {
    setOpen(live);
  }, [live]);
  useEffect(() => {
    if (collapseEpoch > 0) {
      setOpen(false);
    }
  }, [collapseEpoch]);
  useEffect(() => {
    if (!open) {
      return;
    }
    const node = bodyRef.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
    }
  }, [open, text]);

  return (
    <details
      className={`thinking${live ? " is-live" : ""}`}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{live ? "Reasoning…" : "Thought process"}</summary>
      <div className="thinking-body" ref={bodyRef}>
        {text}
      </div>
    </details>
  );
}

function AssistantEntry({
  message,
  tools,
  dark,
  workspace,
  actions,
  canRetry,
  collapseEpoch = 0,
  speechId,
}: {
  message: Extract<Message, { role: "assistant" }>;
  tools: Record<string, ToolState>;
  dark: boolean;
  workspace: string;
  actions: ChatActions;
  canRetry: boolean;
  collapseEpoch?: number;
  speechId?: number;
}) {
  const text = textOf(message.content);
  const thinking = thinkingOf(message.content);
  const calls = toolCallsOf(message.content);
  const streaming = message.stop_reason === "pending";
  const failed = message.stop_reason === "error" || Boolean(message.error_message);
  const speakable = speechId !== undefined && text.trim().length > 0;
  const speaking = useSpeech(speakable ? String(speechId) : null);

  return (
    <article className="entry entry-assistant">
      {thinking ? (
        <ThinkingBlock
          text={thinking}
          live={streaming && !text.trim()}
          collapseEpoch={collapseEpoch}
        />
      ) : null}

      {message.content.map((block, index) => {
        if (block.type === "tool_call") {
          if (block.name === "task") {
            return (
              <SubagentCard
                key={`${block.id}-${index}`}
                call={block}
                tool={tools[block.id]}
                onOpenSession={actions.openSession}
                onStop={actions.stopSubagent}
                collapseEpoch={collapseEpoch}
              />
            );
          }
          return (
            <ToolCard
              key={`${block.id}-${index}`}
              call={block}
              tool={tools[block.id]}
              workspace={workspace}
              onReveal={actions.reveal}
              collapseEpoch={collapseEpoch}
            />
          );
        }
        if (block.type === "image") {
          return (
            <WorkspaceImage
              key={`image-${index}`}
              workspace={workspace}
              src={`data:${block.mime_type};base64,${block.data}`}
              alt="Assistant image"
            />
          );
        }
        if (block.type === "text" && block.text) {
          return (
            <Markdown
              key={`text-${index}`}
              content={block.text}
              dark={dark}
              streaming={streaming}
              workspace={workspace}
              onOpenUrl={actions.openUrl}
              onReveal={actions.reveal}
            />
          );
        }
        return null;
      })}

      {streaming && text.trim() ? <span className="stream-cursor" aria-hidden="true" /> : null}

      {message.error_message ? (
        <div className="message-error">
          <span>{message.error_message}</span>
          {canRetry ? (
            <button type="button" className="link-button" onClick={actions.retry}>
              Retry
            </button>
          ) : null}
        </div>
      ) : null}

      {!streaming && (text || failed || calls.length > 0) ? (
        <div className="entry-actions">
          {text ? <CopyButton text={text} label="Copy message" /> : null}
          {speakable ? (
            <button
              type="button"
              className={`link-button speech-button${speaking ? " is-speaking" : ""}`}
              aria-pressed={speaking}
              title={speaking ? "Stop reading this message" : "Read this message aloud"}
              onClick={() => void toggleSpeech(String(speechId), text)}
            >
              <Icon name={speaking ? "stop" : "speaker"} size={12} />
              {speaking ? "Stop reading" : "Read aloud"}
            </button>
          ) : null}
          {canRetry && !message.error_message ? (
            <button type="button" className="link-button" onClick={actions.retry}>
              Retry
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export const MessageView = memo(function MessageView({
  message,
  tools,
  dark,
  workspace,
  actions,
  canRetry,
  collapseEpoch = 0,
  speechId,
}: MessageViewProps) {
  switch (message.role) {
    case "user":
      return <UserEntry message={message} />;
    case "assistant":
      return (
        <AssistantEntry
          message={message}
          tools={tools}
          dark={dark}
          workspace={workspace}
          actions={actions}
          canRetry={canRetry}
          collapseEpoch={collapseEpoch}
          speechId={speechId}
        />
      );
    case "tool_result":
      return (
        <article className="entry entry-tool-result">
          {message.tool_name === "task" ? (
            <SubagentResultCard
              callId={message.tool_call_id}
              toolName={message.tool_name}
              content={message.content}
              details={message.details}
              isError={message.is_error}
              onOpenSession={actions.openSession}
            />
          ) : (
            <ToolResultCard message={message} />
          )}
        </article>
      );
    case "system":
      return (
        <article className="entry entry-system">
          <span>{message.content}</span>
        </article>
      );
  }
});
