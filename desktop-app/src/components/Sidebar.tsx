import { useState } from "react";
import type { SessionInfo, SessionSummary } from "../lib/ipc";
import { Icon } from "./icons";
import { initials } from "./TopBar";

interface SidebarProps {
  connected: boolean;
  connecting: boolean;
  session: SessionInfo | null;
  workspace: string;
  busy: boolean;
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  search: string;
  recents: string[];
  displayName: string;
  onSearch: (value: string) => void;
  onResume: (session: SessionSummary) => void;
  onSwitchWorkspace: (workspace: string) => void;
  onBrowseWorkspace: () => void;
  onNewSession: () => void;
  onRefreshSessions: () => void;
  onRename: (session: SessionSummary, name: string) => void;
  onExport: (session: SessionSummary) => void;
  onDelete: (session: SessionSummary) => void;
  onOpenSettings: () => void;
}

/** A delegated session plus how deep it sits below its oldest ancestor. */
interface ChildRow {
  entry: SessionSummary;
  depth: number;
}

export function Sidebar({
  connected,
  connecting,
  session,
  workspace,
  busy,
  sessions,
  sessionsLoading,
  search,
  recents,
  displayName,
  onSearch,
  onResume,
  onSwitchWorkspace,
  onBrowseWorkspace,
  onNewSession,
  onRefreshSessions,
  onRename,
  onExport,
  onDelete,
  onOpenSettings,
}: SidebarProps) {
  const [editing, setEditing] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const current = session?.cwd ?? workspace;
  const needle = search.trim().toLowerCase();
  const searching = needle.length > 0;
  const matches = (candidate: SessionSummary) =>
    !searching ||
    [candidate.name ?? "", candidate.id, candidate.cwd, candidate.firstUser ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(needle);

  // Delegated runs are real sessions. Group every descendant under its oldest
  // ancestor that is present in this workspace, so a restart does not show a
  // wall of standalone "You are researching…" chats.
  const byId = new Map(sessions.map((entry) => [entry.id, entry]));
  const childrenByRoot = new Map<string, ChildRow[]>();
  const roots: SessionSummary[] = [];
  const orderedAll = [...sessions].sort(
    (left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime(),
  );
  for (const entry of orderedAll) {
    const { root, depth } = resolveRoot(entry, byId);
    if (depth === 0) {
      roots.push(entry);
      continue;
    }
    const list = childrenByRoot.get(root.id) ?? [];
    list.push({ entry, depth });
    childrenByRoot.set(root.id, list);
  }
  for (const list of childrenByRoot.values()) {
    list.sort(
      (left, right) =>
        new Date(left.entry.createdAt).getTime() - new Date(right.entry.createdAt).getTime(),
    );
  }

  const visibleRoots = roots.filter((root) => {
    if (!searching) {
      return true;
    }
    if (matches(root)) {
      return true;
    }
    return (childrenByRoot.get(root.id) ?? []).some((child) => matches(child.entry));
  });

  const groups = groupByDay(visibleRoots);
  const workspaces = dedupe([current, ...recents].filter(Boolean)).slice(0, 6);

  // Keep the active chat visible when it is a delegated session.
  const activeEntry = session?.sessionId ? byId.get(session.sessionId) : undefined;
  const activeRootId = activeEntry ? resolveRoot(activeEntry, byId).root.id : null;

  const commitRename = (summary: SessionSummary) => {
    const name = draft.trim();
    setEditing(null);
    if (name && name !== summary.name) {
      onRename(summary, name);
    }
  };

  const toggleExpanded = (id: string) => {
    setExpanded((current) => ({ ...current, [id]: !(current[id] ?? searching) }));
  };

  const renderRow = (entry: SessionSummary, childCount: number, depth: number, open: boolean) => {
    const isActive = session?.sessionId === entry.id;
    return (
      <div
        className={`chat-row${isActive ? " is-active" : ""}${depth > 0 ? " is-child" : ""}`}
        key={entry.id}
        style={depth > 0 ? { marginLeft: 12 + (depth - 1) * 12 } : undefined}
      >
        {confirming === entry.id ? (
          <div className="session-confirm" role="alert">
            <span>Delete this chat?</span>
            <button
              type="button"
              className="link-button danger"
              onClick={() => {
                setConfirming(null);
                onDelete(entry);
              }}
            >
              Delete
            </button>
            <button
              type="button"
              className="link-button"
              onClick={() => setConfirming(null)}
            >
              Cancel
            </button>
          </div>
        ) : editing === entry.id ? (
          <div className="session-rename">
            <input
              autoFocus
              value={draft}
              aria-label="Session name"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitRename(entry);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setEditing(null);
                }
              }}
            />
            <button type="button" className="link-button" onClick={() => commitRename(entry)}>
              Save
            </button>
            <button type="button" className="link-button" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        ) : (
          <>
            {depth === 0 && childCount > 0 ? (
              <button
                type="button"
                className="chat-disclosure"
                aria-expanded={open}
                aria-label={`${open ? "Collapse" : "Expand"} ${childCount} subagent ${
                  childCount === 1 ? "chat" : "chats"
                }`}
                title={`${childCount} delegated ${childCount === 1 ? "session" : "sessions"}`}
                onClick={() => toggleExpanded(entry.id)}
              >
                <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
              </button>
            ) : depth === 0 ? (
              <span className="chat-disclosure is-placeholder" aria-hidden="true" />
            ) : null}
            <Icon name="chat" size={14} className="chat-row-icon" />
            <button
              type="button"
              className="chat-main"
              disabled={busy || !connected}
              title={
                busy
                  ? "Finish the current run or approval before switching chats"
                  : `Resume ${entry.id}`
              }
              onClick={() => onResume(entry)}
            >
              <span
                className="chat-title"
                title={entry.name ?? entry.firstUser ?? entry.lastUser ?? entry.id}
              >
                {sessionTitle(entry)}
              </span>
              <span className="chat-meta">
                {entry.parentSession ? (
                  <span className="chat-badge" title={`Child of ${entry.parentSession}`}>
                    subagent
                  </span>
                ) : null}
                {entry.id.slice(0, 7)} · {entry.messages} msgs
                {depth === 0 && childCount > 0 ? ` · ${childCount} subagents` : ""}
              </span>
            </button>
            <div className="chat-actions">
              <button
                type="button"
                className="block-action"
                title="Rename session"
                aria-label={`Rename ${entry.name ?? entry.id}`}
                disabled={busy}
                onClick={() => {
                  setConfirming(null);
                  setEditing(entry.id);
                  setDraft(entry.name ?? "");
                }}
              >
                <Icon name="edit" size={12} />
              </button>
              <button
                type="button"
                className="block-action"
                title="Export as HTML"
                aria-label={`Export ${entry.name ?? entry.id}`}
                onClick={() => onExport(entry)}
              >
                <Icon name="download" size={12} />
              </button>
              <button
                type="button"
                className="block-action is-danger"
                title={busy ? "Finish the current run before deleting" : "Delete session"}
                aria-label={`Delete ${entry.name ?? entry.id}`}
                disabled={busy}
                onClick={() => setConfirming(entry.id)}
              >
                <Icon name="trash" size={12} />
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <aside className="sidebar">
      <button
        type="button"
        className="new-session"
        disabled={!connected || busy}
        title={
          busy
            ? "Finish the current run or approval before starting a new session"
            : "New session (⌘N)"
        }
        onClick={onNewSession}
      >
        <Icon name="plus" size={15} />
        <span>New Session</span>
        <kbd>⌘N</kbd>
      </button>

      <label className="sidebar-search">
        <Icon name="search" size={14} />
        <input
          type="search"
          value={search}
          placeholder="Search sessions..."
          spellCheck={false}
          onChange={(event) => onSearch(event.target.value)}
        />
      </label>

      <section className="sidebar-block">
        <div className="block-head">
          <span>Workspaces</span>
          <span className="block-actions">
            <button
              type="button"
              className="block-action"
              title="Refresh sessions"
              aria-label="Refresh sessions"
              onClick={onRefreshSessions}
            >
              <Icon name="refresh" size={12} />
            </button>
            <button
              type="button"
              className="block-action"
              title="Open workspace…"
              aria-label="Open workspace"
              onClick={onBrowseWorkspace}
            >
              <Icon name="dots" size={15} />
            </button>
          </span>
        </div>
        <div className="workspace-list">
          {workspaces.map((path) => {
            const active = path === current;
            return (
              <button
                key={path}
                type="button"
                className={`workspace-row${active ? " is-active" : ""}`}
                title={path}
                disabled={busy || active || !connected}
                onClick={() => onSwitchWorkspace(path)}
              >
                <Icon name="folder" size={15} />
                <span className="workspace-name">{baseName(path)}</span>
                {active ? <span className="workspace-active">active</span> : null}
              </button>
            );
          })}
        </div>
      </section>

      <section className="sidebar-block chats-block">
        {sessionsLoading && sessions.length === 0 ? (
          <p className="sidebar-note">Loading sessions…</p>
        ) : null}
        {!sessionsLoading && sessions.length === 0 ? (
          <p className="sidebar-note">
            {connected ? "No chats yet. Send a prompt to create one." : "Connecting…"}
          </p>
        ) : null}
        {!sessionsLoading && sessions.length > 0 && visibleRoots.length === 0 ? (
          <p className="sidebar-note">No sessions match “{search.trim()}”.</p>
        ) : null}

        <div className="chat-groups">
          {groups.map(([label, entries]) => (
            <div className="chat-group" key={label}>
              <div className="block-head group-head">
                <span>{label}</span>
                <span className="group-count">
                  {entries.length} {entries.length === 1 ? "chat" : "chats"}
                </span>
              </div>
              {entries.map((entry) => {
                const children = childrenByRoot.get(entry.id) ?? [];
                const visibleChildren =
                  searching && !matches(entry)
                    ? children.filter((child) => matches(child.entry))
                    : children;
                const open =
                  (expanded[entry.id] ?? searching) || entry.id === activeRootId;
                return (
                  <div className="chat-node" key={entry.id}>
                    {renderRow(entry, children.length, 0, open)}
                    {open && visibleChildren.length > 0 ? (
                      <div className="chat-children">
                        {visibleChildren.map((child) =>
                          renderRow(child.entry, 0, child.depth, false),
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </section>

      <footer className="sidebar-profile">
        <span className="profile-avatar">{initials(displayName)}</span>
        <span className="profile-text">
          <strong>{displayName}</strong>
          <span>{connecting ? "Connecting…" : connected ? "Local companion" : "Offline"}</span>
        </span>
        <button
          type="button"
          className="profile-settings"
          title="Settings (⌘,)"
          aria-label="Open settings"
          onClick={onOpenSettings}
        >
          <Icon name="gear" size={16} />
        </button>
      </footer>
    </aside>
  );
}

/**
 * Walks `parent_session` links until it reaches the topmost session present in
 * the list. Missing parents (deleted, or another workspace) and cycles stop the
 * walk, so every session still renders somewhere.
 */
function resolveRoot(
  entry: SessionSummary,
  byId: Map<string, SessionSummary>,
): { root: SessionSummary; depth: number } {
  const seen = new Set<string>([entry.id]);
  let current = entry;
  let depth = 0;
  while (current.parentSession) {
    if (seen.has(current.parentSession)) {
      break;
    }
    const parent = byId.get(current.parentSession);
    if (!parent) {
      break;
    }
    seen.add(parent.id);
    current = parent;
    depth += 1;
  }
  return { root: current, depth };
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

/** Display title: explicit name, then the first prompt, then the last prompt. */
function sessionTitle(entry: SessionSummary): string {
  if (entry.name) {
    return entry.name;
  }
  const text = (entry.firstUser ?? entry.lastUser ?? "").replace(/\s+/g, " ").trim();
  if (!text) {
    return "New session";
  }
  return text.length > 42 ? `${text.slice(0, 42)}…` : text;
}

function groupByDay(entries: SessionSummary[]): Array<[string, SessionSummary[]]> {
  const groups = new Map<string, SessionSummary[]>();
  for (const entry of entries) {
    const label = dayLabel(entry.createdAt);
    const group = groups.get(label) ?? [];
    group.push(entry);
    groups.set(label, group);
  }
  return [...groups.entries()];
}

function dayLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "Earlier";
  }
  const today = new Date();
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const time = date.getTime();
  if (time >= startOfToday) {
    return "Today";
  }
  if (time >= startOfToday - 24 * 60 * 60 * 1000) {
    return "Yesterday";
  }
  return "Previous";
}
