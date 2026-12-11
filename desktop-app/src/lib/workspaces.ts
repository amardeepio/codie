const STORAGE_KEY = "codie.workspaces";
const LIMIT = 6;

/** Recent workspaces, newest first, persisted in the webview. */
export function loadRecentWorkspaces(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .slice(0, LIMIT);
  } catch {
    return [];
  }
}

/** Puts `workspace` at the front, removing duplicates and trimming to the cap. */
export function rememberWorkspace(workspace: string, current: string[]): string[] {
  const next = [workspace, ...current.filter((value) => value !== workspace)].slice(0, LIMIT);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage may be unavailable; the in-memory list still works.
  }
  return next;
}
