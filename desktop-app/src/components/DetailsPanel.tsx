import type {
  AuthStatus,
  RuntimeInfo,
  SessionInfo,
  SubagentMode,
  SubagentsStatus,
} from "../lib/ipc";
import type { SessionState } from "../lib/protocol";
import { Icon } from "./icons";

interface DetailsPanelProps {
  session: SessionInfo | null;
  state: SessionState | null;
  connected: boolean;
  running: boolean;
  stderr: string[];
  autoApprove: boolean;
  auth: AuthStatus | null;
  runtime: RuntimeInfo | null;
  lastLatencyMs: number | null;
  subagents: SubagentsStatus | null;
  subagentEnabled: boolean;
  onAutoApproveChange: (enabled: boolean) => void;
  onSubagentMode: (mode: SubagentMode) => void;
  onSubagentParallel: (limit: number) => void;
  onOpenSubagentSession: (sessionId: string) => void;
  onStopSubagent: (callId: string) => void;
  busy: boolean;
  idleMinutes: number;
  onIdleMinutesChange: (minutes: number) => void;
  onOpenTree: () => void;
  onOpenUsage: () => void;
  onCompact: () => void;
  onClone: () => void;
  onFork: () => void;
  onOpenSettings: () => void;
  onClearStderr: () => void;
  onClose: () => void;
}

export function DetailsPanel({
  session,
  state,
  connected,
  running,
  stderr,
  autoApprove,
  auth,
  runtime,
  lastLatencyMs,
  subagents,
  subagentEnabled,
  onAutoApproveChange,
  onSubagentMode,
  onSubagentParallel,
  onOpenSubagentSession,
  onStopSubagent,
  busy,
  idleMinutes,
  onIdleMinutesChange,
  onOpenTree,
  onOpenUsage,
  onCompact,
  onClone,
  onFork,
  onOpenSettings,
  onClearStderr,
  onClose,
}: DetailsPanelProps) {
  const estimated = state?.estimated_tokens ?? 0;
  const max = state?.context_window ?? 0;
  // The meter tracks the current context, not lifetime usage. Prefer the two
  // raw numbers for a finer percentage; fall back to the CLI's integer.
  const percent = state
    ? max > 0
      ? Math.min(100, Math.max(0, (estimated / max) * 100))
      : Math.min(100, Math.max(0, state.context_percent))
    : 0;
  const lifetime = state?.total_tokens ?? 0;
  const cost = state?.cost ?? 0;
  const cwd = session?.cwd ?? state?.cwd ?? "—";
  const health = !connected ? "OFFLINE" : stderr.some(isErrorLine) ? "DEGRADED" : "HEALTHY";
  const diagnostics = diagnosticLines({ connected, running, runtime, auth, stderr });
  const authReady = Boolean(auth?.providers.some((provider) => provider.usable));

  return (
    <aside className="details" aria-label="Session details">
      <header className="details-head">
        <h2>
          <Icon name="sliders" size={15} />
          Session Details
        </h2>
        <button
          type="button"
          className="icon-button plain"
          onClick={onClose}
          aria-label="Hide session details"
        >
          <Icon name="close" size={15} />
        </button>
      </header>

      <section className="context-card">
        <div className="context-head">
          <span>Context Window</span>
          <strong>{state ? `${percent.toFixed(1)}%` : "—"}</strong>
        </div>
        <div
          className="context-meter"
          role="progressbar"
          aria-label="Context window usage"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
        >
          <span style={{ width: `${percent}%` }} />
        </div>
        <div className="context-foot">
          <span>{state ? `≈${formatTokens(estimated)} tokens` : "—"}</span>
          <span>{max > 0 ? `${formatTokens(max)} max` : "window unknown"}</span>
        </div>
        {state ? (
          <div className="context-usage">
            <span>Session usage</span>
            <span>
              {formatTokens(lifetime)} tokens
              {cost > 0
                ? ` · ${formatCost(cost)}`
                : lifetime > 0
                  ? " · pricing unavailable"
                  : ""}
            </span>
            <button type="button" className="link-button" onClick={onOpenUsage}>
              Usage
            </button>
          </div>
        ) : null}
      </section>

      <section className="details-section">
        <h3>Session Parameters</h3>
        <div className="param-table">
          <div className="param-row">
            <span>Engine</span>
            <strong>{state?.model.model ?? "—"}</strong>
          </div>
          <div className="param-row">
            <span>Thinking Mode</span>
            <strong>{state?.thinking ?? "—"}</strong>
          </div>
          <div className="param-row">
            <span>Messages</span>
            <strong>{state?.messages ?? "—"}</strong>
          </div>
          <div className="param-row">
            <span>Latency</span>
            <strong className={lastLatencyMs ? "is-good" : ""}>
              {lastLatencyMs ? `${lastLatencyMs}ms` : "—"}
            </strong>
          </div>
          <div className="param-row">
            <span>CWD</span>
            <strong className="mono param-path" title={cwd}>
              {middleTruncate(cwd, 24)}
            </strong>
          </div>
        </div>
      </section>

      <section className="details-section">
        <h3>Capabilities &amp; Sandbox</h3>
        <div className="sandbox-card">
          <label className="sandbox-toggle">
            <input
              type="checkbox"
              checked={autoApprove}
              disabled={!connected}
              onChange={(event) => onAutoApproveChange(event.target.checked)}
            />
            <span className="sandbox-check" aria-hidden="true">
              <Icon name="check" size={11} />
            </span>
            <span>Auto-approve safe edits</span>
          </label>
          <p className={autoApprove ? "sandbox-note is-warning" : "sandbox-note"}>
            {autoApprove
              ? "Every mutating tool runs without asking for this session. Switch back off when you are done."
              : "Codie asks for confirmation before executing shell commands, file deletions, or network requests."}
          </p>
        </div>
      </section>

      <section className="details-section">
        <div className="diagnostics-head">
          <h3>Delegation</h3>
          <span className={`health ${subagents?.active ? "health-healthy" : "health-offline"}`}>
            <span className="health-dot" />
            {subagents?.active ? subagents.mode.toUpperCase() : "OFF"}
          </span>
        </div>

        {subagents?.active ? (
          <>
            <div className="delegation-modes" role="group" aria-label="Delegation mode">
              {(["off", "auto", "force"] as SubagentMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`button ghost${subagents.mode === mode ? " is-selected" : ""}`}
                  onClick={() => onSubagentMode(mode)}
                >
                  {mode}
                </button>
              ))}
            </div>
            <div className="param-table">
              <div className="param-row">
                <span>Parallel</span>
                <strong>
                  <select
                    value={subagents.max_parallel}
                    aria-label="Maximum parallel subagents"
                    disabled={subagents.runs.some(
                      (run) => run.state === "queued" || run.state === "running",
                    )}
                    onChange={(event) => onSubagentParallel(Number(event.target.value))}
                  >
                    {[1, 2, 3, 4, 5, 6, 7, 8].map((limit) => (
                      <option key={limit} value={limit}>
                        {limit}
                      </option>
                    ))}
                  </select>
                </strong>
              </div>
              <div className="param-row">
                <span>Running</span>
                <strong>
                  {
                    subagents.runs.filter(
                      (run) => run.state === "queued" || run.state === "running",
                    ).length
                  }
                </strong>
              </div>
              <div className="param-row">
                <span>Types</span>
                <strong>{subagents.types.map((type) => type.name).join(", ")}</strong>
              </div>
            </div>

            {subagents.runs.length > 0 ? (
              <ul className="delegation-runs">
                {subagents.runs.slice(-5).reverse().map((run) => (
                  <li key={run.call_id}>
                    <span className={`run-state is-${run.state}`}>{run.state}</span>
                    <span className="run-label" title={run.description}>
                      {run.agent} · {run.description}
                    </span>
                    <span className="run-activity">
                      {run.state === "running" || run.state === "queued"
                        ? run.activity
                        : `${run.turns} turns`}
                    </span>
                    {run.state === "queued" || run.state === "running" ? (
                      <button
                        type="button"
                        className="link-button danger"
                        onClick={() => onStopSubagent(run.call_id)}
                      >
                        Stop
                      </button>
                    ) : run.session_id && run.persisted ? (
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => onOpenSubagentSession(run.session_id ?? "")}
                      >
                        Open
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="sandbox-note">No delegated runs in this session yet.</p>
            )}
          </>
        ) : (
          <p className="sandbox-note">
            {subagentEnabled
              ? "Delegation is enabled for the app but inactive in this session. Restart the session to apply."
              : "Delegation is disabled for this app."}{" "}
            <button type="button" className="link-button" onClick={onOpenSettings}>
              Open settings
            </button>
          </p>
        )}
      </section>

      <section className="details-section">
        <h3>Session</h3>
        <div className="session-actions">
          <button type="button" className="button ghost" onClick={onOpenTree}>
            Branch tree
          </button>
          <button type="button" className="button ghost" onClick={onOpenUsage}>
            Usage
          </button>
          <button type="button" className="button ghost" disabled={busy} onClick={onCompact}>
            Compact
          </button>
          <button type="button" className="button ghost" disabled={busy} onClick={onClone}>
            Clone
          </button>
          <button type="button" className="button ghost" disabled={busy} onClick={onFork}>
            Fork branch
          </button>
        </div>
        <label className="field idle-field">
          <span>Disconnect when idle</span>
          <select
            value={idleMinutes}
            onChange={(event) => onIdleMinutesChange(Number(event.target.value))}
          >
            <option value={0}>Never</option>
            <option value={15}>15 minutes</option>
            <option value={30}>30 minutes</option>
            <option value={60}>1 hour</option>
          </select>
        </label>
      </section>

      <section className="details-section">
        <h3>Keybindings</h3>
        <ul className="keybindings">
          <li>
            <span>Command Palette</span>
            <kbd>⌘K</kbd>
          </li>
          <li>
            <span>Toggle Inspector</span>
            <kbd>⌘I</kbd>
          </li>
          <li>
            <span>Open Settings</span>
            <kbd>⌘,</kbd>
          </li>
          <li>
            <span>Send Message</span>
            <kbd>⌘↵</kbd>
          </li>
          <li>
            <span>Find in File</span>
            <kbd>⌘F</kbd>
          </li>
          <li>
            <span>Undo / Redo</span>
            <kbd>⌘Z / ⇧⌘Z</kbd>
          </li>
        </ul>
      </section>

      <section className="details-section details-diagnostics">
        <div className="diagnostics-head">
          <h3>Diagnostics</h3>
          <span className={`health health-${health.toLowerCase()}`}>
            <span className="health-dot" />
            {health}
          </span>
        </div>
        <pre className="diagnostics-log">
          {diagnostics.join("\n")}
          {stderr.length > 0 ? (
            <button
              type="button"
              className="diagnostics-clear"
              title="Clear diagnostics"
              onClick={onClearStderr}
            >
              clear
            </button>
          ) : null}
        </pre>
        {authReady ? <span className="diagnostics-auth">credentials ready</span> : null}
      </section>
    </aside>
  );
}

function diagnosticLines({
  connected,
  running,
  runtime,
  auth,
  stderr,
}: {
  connected: boolean;
  running: boolean;
  runtime: RuntimeInfo | null;
  auth: AuthStatus | null;
  stderr: string[];
}): string[] {
  const pid = runtime?.pid ? ` (pid: ${runtime.pid})` : "";
  const credentials = auth?.providers.some((provider) => provider.usable)
    ? "credentials verified via auth.json"
    : auth?.providers.length
      ? "no credentials configured"
      : "auth status pending";
  const status = running
    ? "run in progress"
    : connected
      ? "ready for prompt dispatch"
      : "awaiting workspace";
  const lines = [
    `[rpc] ${connected ? "sidecar connected" : "sidecar offline"}${pid}`,
    `[auth] ${credentials}`,
    `[status] ${status}`,
  ];
  for (const line of stderr.slice(-3)) {
    lines.push(`[log] ${line}`);
  }
  return lines;
}

function isErrorLine(line: string): boolean {
  return /\b(error|panic|fatal|failed|denied)\b/i.test(line);
}

function formatCost(nano: number): string {
  return `$${(Math.max(0, nano) / 1_000_000_000).toFixed(4)}`;
}

function formatTokens(value: number): string {
  if (!value) {
    return "0";
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}m`;
  }
  if (value >= 1000) {
    return `${(value / 1000).toFixed(1)}k`;
  }
  return String(value);
}

function middleTruncate(value: string, max: number): string {
  if (value.length <= max) {
    return value;
  }
  const keep = Math.max(4, Math.floor((max - 1) / 2));
  return `${value.slice(0, keep)}…${value.slice(-keep)}`;
}
