import { useEffect, useState } from "react";
import { CopyButton } from "../../components/CopyButton";
import type { Content, ToolCallBlock } from "../../lib/protocol";
import {
  subagentArgsOf,
  subagentProgressOf,
  subagentResultOf,
  subagentSummary,
  textOf,
} from "../../lib/protocol";
import { stripAnsi } from "../../lib/text";
import type { ToolState, ToolStatus } from "./transcript";

interface SubagentCardProps {
  call: ToolCallBlock;
  tool?: ToolState;
  onOpenSession?: (sessionId: string) => void;
  onStop?: (callId: string) => void;
  collapseEpoch?: number;
}

const STATUS_GLYPH: Record<ToolStatus, string> = {
  pending: "○",
  running: "●",
  success: "✓",
  error: "✕",
  cancelled: "–",
};

/** A `task` call renders as a first-class delegation row: agent, label, live
 * turn/activity, then the terminal status, cost, and child session. */
export function SubagentCard({
  call,
  tool,
  onOpenSession,
  onStop,
  collapseEpoch = 0,
}: SubagentCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (collapseEpoch > 0) {
      setTouched(true);
      setExpanded(false);
    }
  }, [collapseEpoch]);
  const args = subagentArgsOf(tool?.args ?? call.arguments);
  const status = tool?.status ?? "pending";
  const progress = subagentProgressOf(tool?.progress);
  const result = subagentResultOf(tool?.details);
  const running = status === "running" || status === "pending";
  const open = touched ? expanded : status === "error";
  const summary = subagentSummary(stripAnsi(tool?.output ?? ""));
  const elapsed = useElapsed(tool?.startedAt ?? null, running);
  const sessionId = result?.session_id ?? progress?.session_id ?? null;

  return (
    <div className={`tool-card subagent-card is-${status}`}>
      <button
        type="button"
        className="tool-card-header"
        aria-expanded={open}
        onClick={() => {
          setTouched(true);
          setExpanded(!open);
        }}
      >
        <span className={`tool-status is-${status}`} aria-hidden="true">
          {STATUS_GLYPH[status]}
        </span>
        <span className="subagent-name">
          Task · <strong>{result?.agent ?? progress?.agent ?? args.agent}</strong>
        </span>
        <span className="subagent-description" title={args.description}>
          {args.description}
        </span>
        <span className="subagent-meta">
          {running ? liveLabel(progress, elapsed) : finalLabel(result, status, elapsed)}
        </span>
        <span className="tool-card-chevron" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
      </button>

      {open ? (
        <div className="tool-card-body">
          {running && progress?.activity ? (
            <div className="subagent-activity" role="status">
              <span className="subagent-pulse" aria-hidden="true" />
              turn {progress.turns} · {progress.activity}
            </div>
          ) : null}

          {args.prompt ? (
            <details className="subagent-prompt">
              <summary>Prompt</summary>
              <pre>{args.prompt}</pre>
            </details>
          ) : null}

          {summary ? (
            <div className="subagent-summary">
              <pre>{summary}</pre>
            </div>
          ) : running ? (
            <div className="tool-running">Waiting for the subagent…</div>
          ) : null}

          {result?.error ? <div className="subagent-error">{result.error}</div> : null}

          {result ? (
            <div className="subagent-facts">
              <span>{result.status.replace("_", " ")}</span>
              <span>
                {result.turns} turn{result.turns === 1 ? "" : "s"}
              </span>
              {result.usage ? <span>{formatTokens(result.usage.total_tokens)} tokens</span> : null}
              {result.usage ? <span>${result.usage.cost_usd.toFixed(4)}</span> : null}
              {result.depth > 0 ? <span>depth {result.depth}</span> : null}
            </div>
          ) : null}

          <div className="tool-card-actions">
            {!running && sessionId && (result?.persisted ?? true) && onOpenSession ? (
              <button
                type="button"
                className="link-button"
                onClick={() => onOpenSession(sessionId)}
              >
                Open session
              </button>
            ) : null}
            {running && onStop ? (
              <button type="button" className="link-button danger" onClick={() => onStop(call.id)}>
                Stop subagent
              </button>
            ) : null}
            {summary ? <CopyButton text={summary} label="Copy summary" /> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Fallback when a persisted `task` result has no matching call in the
 * transcript (for example after a partial history export). */
export function SubagentResultCard({
  callId,
  toolName,
  content,
  details,
  isError,
  onOpenSession,
}: {
  callId: string;
  toolName: string;
  content: Content[];
  details: unknown;
  isError: boolean;
  onOpenSession?: (sessionId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const result = subagentResultOf(details);
  const summary = subagentSummary(stripAnsi(textOf(content)));
  const sessionId = result?.session_id ?? null;

  return (
    <div className={`tool-card subagent-card${isError ? " is-error" : " is-success"}`}>
      <button
        type="button"
        className="tool-card-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="tool-status" aria-hidden="true">
          {isError ? STATUS_GLYPH.error : STATUS_GLYPH.success}
        </span>
        <span className="subagent-name">
          Task · <strong>{result?.agent ?? "subagent"}</strong>
        </span>
        <span className="subagent-description">{callId}</span>
        <span className="subagent-meta">
          {result ? `${result.status.replace("_", " ")} · ${result.turns} turns` : toolName}
        </span>
        <span className="tool-card-chevron" aria-hidden="true">
          {expanded ? "▾" : "▸"}
        </span>
      </button>
      {expanded || isError ? (
        <div className="tool-card-body">
          {summary ? (
            <div className="subagent-summary">
              <pre>{summary}</pre>
            </div>
          ) : null}
          {result?.error ? <div className="subagent-error">{result.error}</div> : null}
          <div className="tool-card-actions">
            {sessionId && onOpenSession ? (
              <button
                type="button"
                className="link-button"
                onClick={() => onOpenSession(sessionId)}
              >
                Open session
              </button>
            ) : null}
            {summary ? <CopyButton text={summary} label="Copy summary" /> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function liveLabel(
  progress: ReturnType<typeof subagentProgressOf>,
  elapsed: string | null,
): string {
  const parts: string[] = [];
  if (progress) {
    parts.push(`turn ${progress.turns}`);
    if (progress.activity) {
      parts.push(progress.activity);
    }
  }
  if (elapsed) {
    parts.push(elapsed);
  }
  return parts.length > 0 ? parts.join(" · ") : "starting";
}

function finalLabel(
  result: ReturnType<typeof subagentResultOf>,
  status: ToolStatus,
  elapsed: string | null,
): string {
  if (!result) {
    return status === "cancelled" ? "cancelled" : status;
  }
  const parts = [
    result.status.replace("_", " "),
    `${result.turns} turn${result.turns === 1 ? "" : "s"}`,
  ];
  if (result.usage) {
    parts.push(`$${result.usage.cost_usd.toFixed(4)}`);
  }
  if (result.session_id) {
    parts.push(result.session_id.slice(0, 8));
  }
  if (elapsed) {
    parts.push(elapsed);
  }
  return parts.join(" · ");
}

function useElapsed(startedAt: number | null, running: boolean): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running || startedAt === null) {
      return;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, startedAt]);

  if (startedAt === null) {
    return null;
  }
  const seconds = Math.max(0, Math.floor(((running ? now : Date.now()) - startedAt) / 1000));
  if (seconds < 1) {
    return null;
  }
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}m`;
  }
  if (value >= 1000) {
    return `${(value / 1000).toFixed(1)}k`;
  }
  return String(value);
}
