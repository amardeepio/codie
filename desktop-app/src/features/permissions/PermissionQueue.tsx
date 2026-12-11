import { FilePreview } from "../chat/DiffView";
import type { RpcPermissionRequest } from "../../lib/protocol";
import type { PermissionDecision } from "../../lib/ipc";

interface PermissionQueueProps {
  requests: RpcPermissionRequest[];
  workspace: string;
  autoApprove: boolean;
  onDecide: (requestId: string, decision: PermissionDecision) => void;
  onAutoApprove: (enabled: boolean) => void;
}

/** Stacked approval cards. The first request owns the keyboard shortcuts. */
export function PermissionQueue({
  requests,
  workspace,
  autoApprove,
  onDecide,
  onAutoApprove,
}: PermissionQueueProps) {
  if (requests.length === 0) {
    return null;
  }

  return (
    <section className="permission-queue" aria-label="Pending approvals">
      <header className="permission-queue-head">
        <h2>Approval needed</h2>
        {requests.length > 1 ? (
          <span className="permission-count">{requests.length} waiting</span>
        ) : null}
      </header>

      <div className="permission-stack">
        {requests.map((request, index) => (
          <PermissionCard
            key={request.id}
            request={request}
            workspace={workspace}
            active={index === 0}
            onDecide={onDecide}
          />
        ))}
      </div>

      <footer className="permission-footer">
        <span className="muted small">
          `Always allow` applies to this tool for the requesting agent type for the rest of the
          session.
        </span>
        <label className="permission-auto">
          <input
            type="checkbox"
            checked={autoApprove}
            onChange={(event) => onAutoApprove(event.target.checked)}
          />
          Auto-approve mutations
        </label>
      </footer>
    </section>
  );
}

function PermissionCard({
  request,
  workspace,
  active,
  onDecide,
}: {
  request: RpcPermissionRequest;
  workspace: string;
  active: boolean;
  onDecide: (requestId: string, decision: PermissionDecision) => void;
}) {
  const title = permissionTitle(request.tool);
  const target = permissionTarget(request.arguments);

  return (
    <article className={`permission-card${active ? " is-active" : ""}`}>
      <header className="permission-card-head">
        <span className="permission-shield" aria-hidden="true">
          ⛨
        </span>
        <div className="permission-card-title">
          <strong>{title}</strong>
          {target ? <span className="permission-target mono">{target}</span> : null}
        </div>
        <span className="permission-tool mono">{request.tool}</span>
      </header>

      {request.agent ? (
        <p className="permission-origin">
          Requested by subagent <code>{request.agent}</code> · depth {request.depth}
        </p>
      ) : null}

      <div className="permission-preview">
        <PermissionPreview request={request} workspace={workspace} />
      </div>

      <div className="permission-actions">
        <button
          type="button"
          className="button ghost permission-deny"
          onClick={() => onDecide(request.id, "deny")}
        >
          Deny
        </button>
        <div className="permission-actions-right">
          <button
            type="button"
            className="button ghost"
            title={
              request.agent
                ? `Allow ${request.tool} for subagent ${request.agent} for the rest of this session`
                : `Allow ${request.tool} for the rest of this session`
            }
            onClick={() => onDecide(request.id, "allow_always")}
          >
            Always allow
          </button>
          <button
            type="button"
            className="button primary"
            onClick={() => onDecide(request.id, "allow_once")}
          >
            Allow once
          </button>
        </div>
      </div>

      {active ? (
        <p className="permission-hint">
          <kbd>⌘⏎</kbd> Allow once · <kbd>⌘⇧⏎</kbd> Always allow · <kbd>⌘⇧⌫</kbd> Deny
        </p>
      ) : null}
    </article>
  );
}

function PermissionPreview({
  request,
  workspace,
}: {
  request: RpcPermissionRequest;
  workspace: string;
}) {
  const args = request.arguments;
  if (request.tool === "edit") {
    const pairs = editPairs(args);
    if (pairs.length > 0) {
      return (
        <div className="permission-edits">
          {pairs.map((pair, index) => (
            <div className="permission-edit" key={index}>
              <div className="edit-side is-old">
                <span className="edit-side-label">Before</span>
                <pre>{pair.oldText}</pre>
              </div>
              <div className="edit-side is-new">
                <span className="edit-side-label">After</span>
                <pre>{pair.newText}</pre>
              </div>
            </div>
          ))}
        </div>
      );
    }
  }

  if (request.tool === "write") {
    const content = stringField(args, "content");
    if (content !== null) {
      return (
        <div className="permission-write">
          <FilePreview text={content} limit={18} />
        </div>
      );
    }
  }

  if (request.tool === "bash" || request.tool === "powershell") {
    const command = stringField(args, "command");
    return (
      <div className="permission-command">
        <pre>{command ?? summarize(args)}</pre>
        <p className="muted small">Runs in {workspace}</p>
      </div>
    );
  }

  return <pre className="permission-json">{summarize(args)}</pre>;
}

interface EditPair {
  oldText: string;
  newText: string;
}

function editPairs(args: unknown): EditPair[] {
  if (!args || typeof args !== "object") {
    return [];
  }
  const record = args as Record<string, unknown>;
  if (Array.isArray(record.edits)) {
    return record.edits.flatMap((edit) => {
      if (!edit || typeof edit !== "object") {
        return [];
      }
      const candidate = edit as Record<string, unknown>;
      return typeof candidate.oldText === "string" && typeof candidate.newText === "string"
        ? [{ oldText: candidate.oldText, newText: candidate.newText }]
        : [];
    });
  }
  return typeof record.oldText === "string" && typeof record.newText === "string"
    ? [{ oldText: record.oldText, newText: record.newText }]
    : [];
}

function permissionTitle(tool: string): string {
  switch (tool) {
    case "edit":
      return "Edit a file";
    case "write":
      return "Write a file";
    case "bash":
      return "Run a command";
    case "powershell":
      return "Run a PowerShell command";
    default:
      return `Use ${tool}`;
  }
}

function permissionTarget(args: unknown): string {
  return stringField(args, "path") ?? stringField(args, "command") ?? "";
}

function stringField(args: unknown, key: string): string | null {
  if (!args || typeof args !== "object") {
    return null;
  }
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

function summarize(args: unknown): string {
  try {
    return JSON.stringify(args, null, 2) ?? "";
  } catch {
    return String(args);
  }
}
