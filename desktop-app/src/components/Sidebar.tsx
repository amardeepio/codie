import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import type { SessionInfo, SessionSummary } from "../lib/ipc";
import {
  groupSessions,
  sameWorkspace,
  SESSION_GROUP_PAGE,
  sessionAge,
  sessionTime,
  sortSessions,
} from "../lib/sessionHistory";
import {
  loadSidebarPrefs,
  saveSidebarPrefs,
  toggleId,
  type SessionScope,
  type SidebarPrefs,
} from "../lib/sidebarPrefs";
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

interface RowOptions {
  depth: number;
  childCount: number;
  open: boolean;
  archived?: boolean;
}

interface OpenMenu {
  entry: SessionSummary;
  archived: boolean;
  left: number;
  top: number;
}

const MENU_WIDTH = 190;
const MENU_HEIGHT = 196;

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
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [showAllGroups, setShowAllGroups] = useState<Record<string, boolean>>(
    {},
  );
  const [prefs, setPrefs] = useState<SidebarPrefs>(loadSidebarPrefs);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [, setClock] = useState(0);

  // Keep relative times ("4m ago") fresh while the app stays open.
  useEffect(() => {
    const handle = window.setInterval(() => setClock((value) => value + 1), 60_000);
    return () => window.clearInterval(handle);
  }, []);

  useEffect(() => {
    saveSidebarPrefs(prefs);
  }, [prefs]);

  useEffect(() => {
    setMenu(null);
  }, [workspace, session?.sessionId, search, prefs.scope]);

  useEffect(() => {
    if (!menu) {
      return;
    }
    const close = () => setMenu(null);
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) {
        return;
      }
      setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  const now = Date.now();
  const current = session?.cwd ?? workspace;
  const currentLabel = baseName(current) || "workspace";
  const workspaces = dedupe([current, ...recents].filter(Boolean)).slice(0, 6);
  const needle = search.trim().toLowerCase();
  const searching = needle.length > 0;
  const matches = (candidate: SessionSummary) =>
    !searching ||
    [
      candidate.name ?? "",
      candidate.id,
      candidate.cwd,
      candidate.firstUser ?? "",
      candidate.lastUser ?? "",
    ]
      .join(" ")
      .toLowerCase()
      .includes(needle);

  const pinnedIds = new Set(prefs.pinned);
  const archivedIds = new Set(prefs.archived);
  const scopedSessions =
    prefs.scope === "all"
      ? sessions
      : sessions.filter((entry) => sameWorkspace(entry.cwd, current));

  // Delegated runs are real sessions. Group every descendant under its oldest
  // ancestor that is present in this workspace, so a restart does not show a
  // wall of standalone "You are researching…" chats.
  const byId = new Map(scopedSessions.map((entry) => [entry.id, entry]));
  const childrenByRoot = new Map<string, ChildRow[]>();
  const roots: SessionSummary[] = [];
  for (const entry of sortSessions(scopedSessions)) {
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
      (left, right) => sessionTime(left.entry) - sessionTime(right.entry),
    );
  }

  const titleCounts = new Map<string, number>();
  for (const entry of roots) {
    const key = sessionTitle(entry).toLowerCase();
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
  }

  const childrenOf = (entry: SessionSummary) =>
    (childrenByRoot.get(entry.id) ?? []).filter(
      (child) => !archivedIds.has(child.entry.id),
    );

  const visibleRoots = roots.filter(
    (root) =>
      matches(root) || childrenOf(root).some((child) => matches(child.entry)),
  );
  const pinnedRoots = visibleRoots.filter(
    (root) => pinnedIds.has(root.id) && !archivedIds.has(root.id),
  );
  const dateRoots = visibleRoots.filter(
    (root) => !pinnedIds.has(root.id) && !archivedIds.has(root.id),
  );
  const archivedEntries = sortSessions(
    scopedSessions.filter(
      (entry) => archivedIds.has(entry.id) && matches(entry),
    ),
  );
  const groups = groupSessions(dateRoots, now);
  const totalVisible =
    pinnedRoots.length + dateRoots.length + archivedEntries.length;

  // Keep the active chat visible when it is a delegated session.
  const activeEntry = session?.sessionId ? byId.get(session.sessionId) : undefined;
  const activeRootId = activeEntry
    ? resolveRoot(activeEntry, byId).root.id
    : null;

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

  const groupOpen = (label: string) =>
    openGroups[label] ?? (label === "Archived" ? searching : true);
  const toggleGroup = (label: string) =>
    setOpenGroups((current) => ({ ...current, [label]: !groupOpen(label) }));
  const groupShowsAll = (label: string) =>
    searching || (showAllGroups[label] ?? false);
  const showMore = (label: string) =>
    setShowAllGroups((current) => ({ ...current, [label]: true }));

  const changeScope = (scope: SessionScope) => {
    setPrefs((current) => ({ ...current, scope }));
  };
  const togglePin = (id: string) => {
    setPrefs((current) => ({
      ...current,
      pinned: toggleId(current.pinned, id),
    }));
  };
  const toggleArchive = (id: string) => {
    setPrefs((current) => ({
      ...current,
      archived: toggleId(current.archived, id),
    }));
  };

  const openMenu = (
    event: ReactMouseEvent<HTMLButtonElement>,
    entry: SessionSummary,
    archived: boolean,
  ) => {
    event.stopPropagation();
    if (menu?.entry.id === entry.id) {
      setMenu(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(window.innerWidth - MENU_WIDTH - 8, rect.right - MENU_WIDTH),
    );
    const top =
      rect.bottom + MENU_HEIGHT + 8 > window.innerHeight
        ? Math.max(8, rect.top - MENU_HEIGHT - 6)
        : rect.bottom + 6;
    setMenu({ entry, archived, left, top });
  };

  const renderRow = (entry: SessionSummary, options: RowOptions) => {
    const { depth, childCount, open, archived: isArchived = false } = options;
    const isActive = session?.sessionId === entry.id;
    const isPinned = pinnedIds.has(entry.id);
    const showWorkspace =
      prefs.scope === "all" && !sameWorkspace(entry.cwd, current);
    const age = sessionAge(entry, now);
    const title = sessionTitle(entry);
    const duplicate = (titleCounts.get(title.toLowerCase()) ?? 0) > 1;
    const snippet = duplicate ? sessionSnippet(entry, title) : "";

    return (
      <div
        className={`chat-row${isActive ? " is-active" : ""}${
          depth > 0 ? " is-child" : ""
        }${isPinned ? " is-pinned" : ""}${
          isArchived ? " is-archived" : ""
        }`}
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
                  : `Resume ${entry.name ?? entry.firstUser ?? entry.id}`
              }
              onClick={() => onResume(entry)}
            >
              <span
                className="chat-title"
                title={entry.name ?? entry.firstUser ?? entry.lastUser ?? entry.id}
              >
                {title}
              </span>
              {snippet ? (
                <span className="chat-snippet" title={snippet}>
                  {snippet}
                </span>
              ) : null}
              <span className="chat-meta">
                {entry.parentSession ? (
                  <span className="chat-badge" title={`Child of ${entry.parentSession}`}>
                    subagent
                  </span>
                ) : null}
                {isPinned ? (
                  <Icon
                    name="star"
                    size={9}
                    className="chat-pin-mark"
                    fill="currentColor"
                  />
                ) : null}
                {showWorkspace ? (
                  <span className="chat-workspace" title={entry.cwd}>
                    <Icon name="folder" size={9} />
                    <span className="chat-workspace-name">
                      {baseName(entry.cwd) || "workspace"}
                    </span>
                  </span>
                ) : null}
                {age ? (
                  <>
                    <span className="chat-age">{age}</span>
                    <span className="chat-meta-sep">·</span>
                  </>
                ) : null}
                <span>{entry.messages} msgs</span>
                {depth === 0 && childCount > 0 ? (
                  <>
                    <span className="chat-meta-sep">·</span>
                    <span>{childCount} subagents</span>
                  </>
                ) : null}
              </span>
            </button>
            <div className="chat-actions">
              {depth === 0 && !isArchived ? (
                <button
                  type="button"
                  className={`block-action chat-pin${isPinned ? " is-pinned" : ""}`}
                  title={isPinned ? "Unpin session" : "Pin session"}
                  aria-label={`${isPinned ? "Unpin" : "Pin"} ${
                    entry.name ?? entry.id
                  }`}
                  aria-pressed={isPinned}
                  onClick={() => togglePin(entry.id)}
                >
                  <Icon
                    name="star"
                    size={12}
                    fill={isPinned ? "currentColor" : "none"}
                  />
                </button>
              ) : null}
              <button
                type="button"
                className="block-action"
                title="Session actions"
                aria-label={`Session actions for ${entry.name ?? entry.id}`}
                aria-haspopup="menu"
                aria-expanded={menu?.entry.id === entry.id}
                onClick={(event) => openMenu(event, entry, isArchived)}
              >
                <Icon name="dots" size={14} />
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  const renderRoot = (entry: SessionSummary) => {
    const children = childrenOf(entry);
    const visibleChildren =
      searching && !matches(entry)
        ? children.filter((child) => matches(child.entry))
        : children;
    const open =
      (expanded[entry.id] ?? searching) || entry.id === activeRootId;
    return (
      <div className="chat-node" key={entry.id}>
        {renderRow(entry, { depth: 0, childCount: children.length, open })}
        {open && visibleChildren.length > 0 ? (
          <div className="chat-children">
            {visibleChildren.map((child) =>
              renderRow(child.entry, {
                depth: child.depth,
                childCount: 0,
                open: false,
              }),
            )}
          </div>
        ) : null}
      </div>
    );
  };

  const renderArchivedRow = (entry: SessionSummary) => (
    <div className="chat-node" key={entry.id}>
      {renderRow(entry, {
        depth: 0,
        childCount: 0,
        open: false,
        archived: true,
      })}
    </div>
  );

  const renderGroup = (
    label: string,
    entries: SessionSummary[],
    kind: "roots" | "archived",
  ) => {
    const open = groupOpen(label);
    const showAll = groupShowsAll(label);
    const visible = showAll ? entries : entries.slice(0, SESSION_GROUP_PAGE);
    return (
      <div className="chat-group" key={label}>
        <div className="block-head group-head">
          <button
            type="button"
            className="group-toggle"
            aria-expanded={open}
            onClick={() => toggleGroup(label)}
          >
            <Icon name={open ? "chevron-down" : "chevron-right"} size={11} />
            <span>{label}</span>
          </button>
          <span className="group-count">
            {entries.length} {entries.length === 1 ? "chat" : "chats"}
          </span>
        </div>
        {open ? (
          <>
            {visible.map((entry) =>
              kind === "roots" ? renderRoot(entry) : renderArchivedRow(entry),
            )}
            {!showAll && entries.length > SESSION_GROUP_PAGE ? (
              <button
                type="button"
                className="group-more"
                onClick={() => showMore(label)}
              >
                Show {entries.length - SESSION_GROUP_PAGE} more
              </button>
            ) : null}
          </>
        ) : null}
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
        <div className="block-head chats-head">
          <span className="chats-title" title={prefs.scope === "all" ? "Chats from every recent workspace" : current}>
            <span>Chats</span>
            <span className="chats-scope">
              · {prefs.scope === "all" ? "all workspaces" : currentLabel}
            </span>
          </span>
          <span className="scope-switch" role="group" aria-label="Session scope">
            <button
              type="button"
              className={prefs.scope === "workspace" ? "is-active" : ""}
              aria-pressed={prefs.scope === "workspace"}
              title="Only chats in this workspace"
              onClick={() => changeScope("workspace")}
            >
              Here
            </button>
            <button
              type="button"
              className={prefs.scope === "all" ? "is-active" : ""}
              aria-pressed={prefs.scope === "all"}
              title="Chats from every recent workspace"
              onClick={() => changeScope("all")}
            >
              All
            </button>
          </span>
        </div>

        {sessionsLoading && sessions.length === 0 ? (
          <p className="sidebar-note">Loading sessions…</p>
        ) : null}
        {!sessionsLoading && sessions.length === 0 ? (
          <p className="sidebar-note">
            {connected ? "No chats yet. Send a prompt to create one." : "Connecting…"}
          </p>
        ) : null}
        {!sessionsLoading && sessions.length > 0 && totalVisible === 0 ? (
          <p className="sidebar-note">
            {searching
              ? `No sessions match “${search.trim()}”.`
              : prefs.scope === "workspace"
                ? `No chats in ${currentLabel} yet.`
                : "No chats yet."}
          </p>
        ) : null}

        <div className="chat-groups">
          {pinnedRoots.length > 0
            ? renderGroup("Pinned", pinnedRoots, "roots")
            : null}
          {groups.map(([label, entries]) => renderGroup(label, entries, "roots"))}
          {archivedEntries.length > 0
            ? renderGroup("Archived", archivedEntries, "archived")
            : null}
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

      {menu
        ? createPortal(
            <div
              ref={menuRef}
              className="session-menu"
              role="menu"
              style={{ left: menu.left, top: menu.top }}
            >
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  setMenu(null);
                  setConfirming(null);
                  setEditing(menu.entry.id);
                  setDraft(menu.entry.name ?? "");
                }}
              >
                <Icon name="edit" size={13} />
                Rename
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const entry = menu.entry;
                  setMenu(null);
                  onExport(entry);
                }}
              >
                <Icon name="download" size={13} />
                Export as HTML
              </button>
              <div className="session-menu-sep" />
              {menu.archived ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const id = menu.entry.id;
                    setMenu(null);
                    toggleArchive(id);
                  }}
                >
                  <Icon name="archive" size={13} />
                  Restore from archive
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const id = menu.entry.id;
                      setMenu(null);
                      togglePin(id);
                    }}
                  >
                    <Icon
                      name="star"
                      size={13}
                      fill={pinnedIds.has(menu.entry.id) ? "currentColor" : "none"}
                    />
                    {pinnedIds.has(menu.entry.id) ? "Unpin" : "Pin to top"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const id = menu.entry.id;
                      setMenu(null);
                      toggleArchive(id);
                    }}
                  >
                    <Icon name="archive" size={13} />
                    Archive
                  </button>
                </>
              )}
              <div className="session-menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="is-danger"
                disabled={busy}
                onClick={() => {
                  const id = menu.entry.id;
                  setMenu(null);
                  setConfirming(id);
                }}
              >
                <Icon name="trash" size={13} />
                Delete
              </button>
            </div>,
            document.body,
          )
        : null}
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
  const text = cleanTitle(entry.firstUser ?? entry.lastUser ?? "");
  return text || "New session";
}

/** Secondary line for chats whose auto-title is not unique. */
function sessionSnippet(entry: SessionSummary, title: string): string {
  for (const value of [entry.lastUser, entry.firstUser]) {
    const text = cleanTitle(value ?? "");
    if (text && text.toLowerCase() !== title.toLowerCase()) {
      return text;
    }
  }
  return "";
}

/** Strips the most common prompt markup so titles read like topics. */
function cleanTitle(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_>#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
