import { useEffect, useState } from "react";
import { Spinner } from "../../components/Spinner";
import { subagentArgsOf, subagentProgressOf } from "../../lib/protocol";
import type { ToolState } from "./transcript";

export type WorkingPhase = "waiting" | "thinking";

interface WorkingIndicatorProps {
  tools: Record<string, ToolState>;
  phase: WorkingPhase;
}

/** Shown between the last transcript entry and the composer while the agent is
 * working and no assistant text is streaming yet. The label always says what
 * the run is doing, so a stalled stream never looks like an idle caret. */
export function WorkingIndicator({ tools, phase }: WorkingIndicatorProps) {
  const running = Object.values(tools)
    .reverse()
    .find((tool) => tool.status === "running");
  const label = running
    ? running.name === "task"
      ? delegatingLabel(running)
      : `Running ${running.name}…`
    : phase === "thinking"
      ? "Thinking…"
      : "Waiting for the model…";

  // Reassures the user when the provider is slow to send the first token.
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - started) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div className="entry entry-working" role="status" aria-live="polite">
      <Spinner label={label} />
      <span className="working-label">{label}</span>
      {elapsed >= 3 ? (
        <span className="working-elapsed" aria-hidden="true">
          {elapsed}s
        </span>
      ) : null}
    </div>
  );
}

function delegatingLabel(tool: ToolState): string {
  const args = subagentArgsOf(tool.args);
  const progress = subagentProgressOf(tool.progress);
  const agent = progress?.agent ?? args.agent;
  if (progress?.activity) {
    return `Delegating · ${agent} · turn ${progress.turns} · ${progress.activity}`;
  }
  return `Delegating · ${agent} · ${args.description}…`;
}
