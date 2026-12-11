import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { SessionEntriesResponse, SessionStatsResponse, UsageTotals } from "../../lib/ipc";
import type { Message } from "../../lib/protocol";

const count = new Intl.NumberFormat("en-US");

export function formatTokens(value: number | null | undefined): string {
  return count.format(Math.max(0, Math.round(value ?? 0)));
}

export function formatUsd(nano: number | null | undefined): string {
  return `$${(Math.max(0, nano ?? 0) / 1_000_000_000).toFixed(4)}`;
}

function Modal({
  title,
  subtitle,
  onClose,
  children,
  footer,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <section className="session-modal" role="dialog" aria-modal="true" aria-label={title}>
        <header className="session-modal-head">
          <div>
            <h2>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <button type="button" className="icon-button plain" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="session-modal-body">{children}</div>
        {footer ? <footer className="session-modal-foot">{footer}</footer> : null}
      </section>
    </div>
  );
}

interface SessionTreeDialogProps {
  open: boolean;
  entries: SessionEntriesResponse | null;
  busy: boolean;
  onClose: () => void;
  onSwitch: (entryId: string) => void;
  onFork: (entryId: string | null) => void;
}

/** Branch navigator over the persisted session entry tree. */
export function SessionTreeDialog({
  open,
  entries,
  busy,
  onClose,
  onSwitch,
  onFork,
}: SessionTreeDialogProps) {
  if (!open) {
    return null;
  }
  const rows = entries?.tree ?? [];
  const leaf = entries?.leaf_target ?? entries?.leaf ?? null;
  return (
    <Modal
      title="Session tree"
      subtitle="Switch the active branch or copy a branch into a new session."
      onClose={onClose}
      footer={
        <>
          <span className="session-modal-hint">
            {rows.length} entries · branch head {leaf ? leaf.slice(0, 8) : "—"}
          </span>
          <button type="button" className="button ghost" disabled={busy} onClick={() => onFork(null)}>
            Fork current branch
          </button>
          <button type="button" className="button" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      {rows.length === 0 ? (
        <p className="session-empty">This session has no persisted entries yet.</p>
      ) : (
        <ol className="tree-list">
          {rows.map((row) => (
            <li
              key={row.id}
              className={`tree-row${row.on_branch ? " is-branch" : ""}${row.id === leaf ? " is-leaf" : ""}`}
              style={{ paddingLeft: 10 + row.depth * 16 }}
            >
              <span className="tree-dot" aria-hidden="true">
                {row.id === leaf ? "●" : row.on_branch ? "│" : "○"}
              </span>
              <div className="tree-copy">
                <strong>{row.kind}</strong>
                <span title={row.description}>{row.description}</span>
                <code>{row.id.slice(0, 8)}</code>
              </div>
              <div className="tree-actions">
                <button
                  type="button"
                  className="link-button"
                  disabled={busy || row.id === leaf}
                  onClick={() => onSwitch(row.id)}
                >
                  Branch here
                </button>
                <button
                  type="button"
                  className="link-button"
                  disabled={busy}
                  onClick={() => onFork(row.id)}
                >
                  Fork
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}
    </Modal>
  );
}

interface UsageDialogProps {
  open: boolean;
  stats: SessionStatsResponse | null;
  messages: Message[];
  sessionId: string | null;
  onClose: () => void;
  onExport: () => void;
}

function UsageSummary({ totals }: { totals: UsageTotals }) {
  return (
    <div className="usage-grid">
      <div>
        <span>Input</span>
        <strong>{formatTokens(totals.input)}</strong>
      </div>
      <div>
        <span>Output</span>
        <strong>{formatTokens(totals.output)}</strong>
      </div>
      <div>
        <span>Cache read</span>
        <strong>{formatTokens(totals.cache_read)}</strong>
      </div>
      <div>
        <span>Cache write</span>
        <strong>{formatTokens(totals.cache_write)}</strong>
      </div>
      <div>
        <span>Total tokens</span>
        <strong>{formatTokens(totals.total_tokens)}</strong>
      </div>
      <div>
        <span>Cost</span>
        <strong>{formatUsd(totals.cost.total)}</strong>
      </div>
    </div>
  );
}

/** Branch-scoped spend, context, and per-turn usage. */
export function UsageDialog({
  open,
  stats,
  messages,
  sessionId,
  onClose,
  onExport,
}: UsageDialogProps) {
  const turns = useMemo(
    () =>
      messages.filter(
        (message): message is Extract<Message, { role: "assistant" }> =>
          message.role === "assistant",
      ),
    [messages],
  );
  if (!open) {
    return null;
  }
  const totals = stats?.totals;
  const contextPercent =
    stats && stats.context_window > 0
      ? Math.min(100, Math.max(0, (stats.estimated_tokens / stats.context_window) * 100))
      : Math.min(100, Math.max(0, stats?.context_percent ?? 0));
  return (
    <Modal
      title="Usage"
      subtitle={sessionId ? `Session ${sessionId.slice(0, 8)}` : "Ephemeral session"}
      onClose={onClose}
      footer={
        <>
          <span className="session-modal-hint">
            Totals cover the selected branch, including delegated work.
          </span>
          <button type="button" className="button ghost" onClick={onExport} disabled={!totals}>
            Export CSV
          </button>
          <button type="button" className="button" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <section className="usage-context">
        <div className="usage-context-head">
          <span>Context window</span>
          <strong>{contextPercent.toFixed(1)}%</strong>
        </div>
        <div className="context-meter" role="progressbar" aria-valuenow={Math.round(contextPercent)} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${contextPercent}%` }} />
        </div>
        <div className="usage-context-foot">
          <span>{formatTokens(stats?.estimated_tokens)} estimated</span>
          <span>{formatTokens(stats?.context_window)} max</span>
        </div>
      </section>

      {totals ? <UsageSummary totals={totals} /> : <p className="session-empty">No usage recorded yet.</p>}

      {stats && Object.keys(stats.by_kind).length > 0 ? (
        <section className="usage-kinds">
          <h3>By kind</h3>
          {Object.entries(stats.by_kind).map(([kind, usage]) => (
            <div key={kind} className="usage-kind-row">
              <span>{kind}</span>
              <span>{formatTokens(usage.total_tokens)} tok</span>
              <span>{formatUsd(usage.cost.total)}</span>
            </div>
          ))}
        </section>
      ) : null}

      <section className="usage-turns">
        <h3>Turns</h3>
        {turns.length === 0 ? (
          <p className="session-empty">No assistant turns on this branch.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Model</th>
                <th>Input</th>
                <th>Output</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {turns.map((turn, index) => (
                <tr key={`${turn.timestamp}-${index}`}>
                  <td>{index + 1}</td>
                  <td title={turn.model}>{turn.model.replace(/^.*\//, "")}</td>
                  <td>{formatTokens(turn.usage.input)}</td>
                  <td>{formatTokens(turn.usage.output)}</td>
                  <td>{formatUsd(turn.usage.cost.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Modal>
  );
}

interface CompactionDialogProps {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  onCompact: (instructions: string | null) => void;
}

/** Confirms a one-shot compaction, which spends provider tokens. */
export function CompactionDialog({ open, busy, onClose, onCompact }: CompactionDialogProps) {
  const [instructions, setInstructions] = useState("");
  useEffect(() => {
    if (open) {
      setInstructions("");
    }
  }, [open]);
  if (!open) {
    return null;
  }
  return (
    <Modal
      title="Compact context"
      subtitle="Replace the older prefix with a summary. This makes one provider request."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="button ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={() => onCompact(instructions.trim() || null)}
          >
            {busy ? "Compacting…" : "Compact"}
          </button>
        </>
      }
    >
      <label className="field">
        <span>Custom instructions (optional)</span>
        <textarea
          value={instructions}
          rows={4}
          placeholder="Keep the open refactor plan and the failing test details."
          onChange={(event) => setInstructions(event.target.value)}
        />
      </label>
      <p className="session-modal-hint">
        The transcript is preserved on disk; only the model-visible context is shortened.
      </p>
    </Modal>
  );
}
