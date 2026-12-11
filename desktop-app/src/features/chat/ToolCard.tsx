import { useEffect, useMemo, useState } from "react";
import { CopyButton } from "../../components/CopyButton";
import { WorkspaceImage } from "../../components/WorkspaceImage";
import { extensionOf, isImageName } from "../../lib/attachments";
import type { ToolCallBlock, ToolResultMessage } from "../../lib/protocol";
import {
  pathArgument,
  renderHintOf,
  stringArgument,
  summarizeArguments,
  textOf,
  type RenderHint,
} from "../../lib/protocol";
import { useEditorStatus } from "../../lib/editor";
import { openInEditor } from "../../lib/ipc";
import { stripAnsi } from "../../lib/text";
import { DiffView, diffSummary } from "./DiffView";
import { FilePreview } from "./DiffView";
import type { ToolState, ToolStatus } from "./transcript";

const OUTPUT_PREVIEW_LINES = 28;

interface ToolCardProps {
  call: ToolCallBlock;
  tool?: ToolState;
  workspace: string;
  onReveal: (path: string) => void;
  collapseEpoch?: number;
}

const STATUS_GLYPH: Record<ToolStatus, string> = {
  pending: "○",
  running: "●",
  success: "✓",
  error: "✕",
  cancelled: "–",
};

const STATUS_LABEL: Record<ToolStatus, string> = {
  pending: "queued",
  running: "running",
  success: "done",
  error: "failed",
  cancelled: "cancelled",
};

export function ToolCard({
  call,
  tool,
  workspace,
  onReveal,
  collapseEpoch = 0,
}: ToolCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [touched, setTouched] = useState(false);
  const [externalError, setExternalError] = useState<string | null>(null);
  const editorStatus = useEditorStatus();
  useEffect(() => {
    if (collapseEpoch > 0) {
      setTouched(true);
      setExpanded(false);
    }
  }, [collapseEpoch]);
  const status = tool?.status ?? "pending";
  const args = tool?.args ?? call.arguments;
  const output = stripAnsi(tool?.output ?? "");
  const hint = renderHintOf(tool?.details);
  const path = pathArgument(args);
  // Failures and completed image writes open automatically until the user
  // toggles the card, so a generated chart is visible without a click.
  const imageWrite =
    call.name === "write" && Boolean(path) && isImageName(path ?? "") && status === "success";
  const open = touched ? expanded : status === "error" || imageWrite;
  const duration = tool?.durationMs ?? null;

  return (
    <div className={`tool-card is-${status}`}>
      <button
        type="button"
        className="tool-card-header"
        aria-expanded={open}
        onClick={() => {
          setTouched(true);
          setExpanded(!open);
        }}
      >
        <span className={`tool-status is-${status}`} title={STATUS_LABEL[status]} aria-hidden="true">
          {STATUS_GLYPH[status]}
        </span>
        <span className="tool-card-name">{call.name}</span>
        <span className="tool-card-target">{toolTarget(call.name, args)}</span>
        {hint?.kind === "diff" ? <DiffStat text={hint.text} /> : null}
        {duration !== null ? <span className="tool-card-duration">{formatDuration(duration)}</span> : null}
        <span className="tool-card-chevron" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
      </button>

      {open ? (
        <div className="tool-card-body">
          <ToolBody
            name={call.name}
            hint={hint}
            args={args}
            output={output}
            status={status}
            workspace={workspace}
            onReveal={onReveal}
          />
          <div className="tool-card-actions">
            {path ? (
              <>
                <button
                  type="button"
                  className="link-button"
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent("codie-open-file", {
                        detail: { workspace, path },
                      }),
                    )
                  }
                >
                  Open
                </button>
                {editorStatus?.vscode ? (
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => {
                      void openInEditor(workspace, path).catch((error: unknown) => {
                        setExternalError(String(error));
                      });
                    }}
                  >
                    VS Code
                  </button>
                ) : null}
                <button type="button" className="link-button" onClick={() => onReveal(path)}>
                  Reveal
                </button>
              </>
            ) : null}
            {externalError ? <span className="tool-external-error">{externalError}</span> : null}
            {hint || output ? <CopyButton text={hint?.text ?? output} label="Copy output" /> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Fallback for a persisted result with no matching call in the transcript. */
export function ToolResultCard({ message }: { message: ToolResultMessage }) {
  const [expanded, setExpanded] = useState(false);
  const text = stripAnsi(textOf(message.content));

  return (
    <div className={`tool-card${message.is_error ? " is-error" : " is-success"}`}>
      <button
        type="button"
        className="tool-card-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span
          className={`tool-status ${message.is_error ? "is-error" : "is-success"}`}
          aria-hidden="true"
        >
          {message.is_error ? STATUS_GLYPH.error : STATUS_GLYPH.success}
        </span>
        <span className="tool-card-name">{message.tool_name}</span>
        <span className="tool-card-target">{text.split("\n", 1)[0].slice(0, 80)}</span>
        {message.duration_ms ? (
          <span className="tool-card-duration">{formatDuration(message.duration_ms)}</span>
        ) : null}
        <span className="tool-card-chevron" aria-hidden="true">
          {expanded ? "▾" : "▸"}
        </span>
      </button>
      {expanded || message.is_error ? (
        <div className="tool-card-body">
          <OutputBlock text={text} isError={message.is_error} />
          <div className="tool-card-actions">
            <CopyButton text={text} label="Copy output" />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ToolBody({
  name,
  hint,
  args,
  output,
  status,
  workspace,
  onReveal,
}: {
  name: string;
  hint: RenderHint | null;
  args: unknown;
  output: string;
  status: ToolStatus;
  workspace: string;
  onReveal: (path: string) => void;
  collapseEpoch?: number;
}) {
  if (hint?.kind === "diff") {
    return <DiffView text={hint.text} />;
  }
  if (name === "write") {
    const content = hint?.kind === "code" ? hint.text : stringArgument(args, "content");
    const written = pathArgument(args);
    if (written && isImageName(written) && status === "success") {
      return (
        <div className="tool-image">
          <WorkspaceImage workspace={workspace} src={written} alt={written} onReveal={onReveal} />
          {extensionOf(written) === "svg" && content ? (
            <details className="tool-image-source">
              <summary>Show source</summary>
              <FilePreview text={content} />
            </details>
          ) : null}
        </div>
      );
    }
    if (content) {
      return (
        <div className="tool-write">
          <FilePreview text={content} />
        </div>
      );
    }
  }
  if (output) {
    return <OutputBlock text={output} isError={status === "error"} />;
  }
  if (status === "running") {
    return <div className="tool-running">Running…</div>;
  }
  if (status === "cancelled" || status === "pending") {
    return <div className="tool-running muted">{STATUS_LABEL[status]}</div>;
  }
  return null;
}

function OutputBlock({ text, isError }: { text: string; isError: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => text.split("\n"), [text]);
  const over = lines.length > OUTPUT_PREVIEW_LINES;
  const hidden = over && !expanded ? lines.length - OUTPUT_PREVIEW_LINES : 0;
  const body = hidden > 0 ? lines.slice(-OUTPUT_PREVIEW_LINES).join("\n") : text;

  return (
    <div className={`tool-output${isError ? " is-error" : ""}`}>
      {hidden > 0 ? <div className="output-note">… {hidden} earlier lines</div> : null}
      <pre>{body || "(no output)"}</pre>
      {over ? (
        <button type="button" className="link-button" onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Show fewer lines" : `Show all ${lines.length} lines`}
        </button>
      ) : null}
    </div>
  );
}

function DiffStat({ text }: { text: string }) {
  const stats = useMemo(() => diffSummary(text), [text]);
  return (
    <span className="tool-card-stat" title={`${stats.added} added, ${stats.removed} removed`}>
      <span className="stat-add">+{stats.added}</span> <span className="stat-del">−{stats.removed}</span>
    </span>
  );
}

function toolTarget(name: string, args: unknown): string {
  const path = pathArgument(args);
  if (path) {
    return path;
  }
  if (name === "bash" || name === "powershell") {
    const command = stringArgument(args, "command");
    if (command) {
      return command.split("\n", 1)[0].slice(0, 90);
    }
  }
  return summarizeArguments(args);
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  return `${(ms / 1000).toFixed(1)} s`;
}
