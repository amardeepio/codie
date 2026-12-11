export interface TabItem {
  id: string;
  workspace: string;
  sessionId: string | null;
  running: boolean;
  pending: number;
}

interface TabBarProps {
  tabs: TabItem[];
  activeId: string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
}

/** In-window tabs over independent sessions. */
export function TabBar({ tabs, activeId, onSelect, onClose, onNew }: TabBarProps) {
  return (
    <div className="tab-bar" data-tauri-drag-region>
      <div className="tab-strip" role="tablist" aria-label="Open sessions">
        {tabs.map((tab) => {
          const label = baseName(tab.workspace) || "workspace";
          const session = tab.sessionId ? ` · ${tab.sessionId.slice(0, 4)}` : "";
          const active = tab.id === activeId;
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              className={`tab${active ? " is-active" : ""}`}
              title={`${label}${session}`}
              onClick={() => onSelect(tab.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelect(tab.id);
                }
              }}
            >
              <span
                className={`tab-status${tab.running ? " is-running" : ""}${tab.pending > 0 ? " is-blocked" : ""}`}
                aria-hidden="true"
              >
                {tab.pending > 0 ? tab.pending : tab.running ? "●" : ""}
              </span>
              <span className="tab-label">
                {label}
                <span className="tab-session">{session}</span>
              </span>
              <button
                type="button"
                className="tab-close"
                aria-label={`Close ${label}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onClose(tab.id);
                }}
              >
                ×
              </button>
            </div>
          );
        })}
        <button type="button" className="tab-new" onClick={onNew} aria-label="New tab" title="New tab (⌘T)">
          +
        </button>
      </div>
    </div>
  );
}

function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? (parts[parts.length - 1] ?? "") : "";
}
