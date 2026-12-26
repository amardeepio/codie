/** Persisted sidebar history preferences: pins, archive, and list scope. */

export type SessionScope = "workspace" | "all";

export interface SidebarPrefs {
  pinned: string[];
  archived: string[];
  scope: SessionScope;
}

const STORAGE_KEY = "codie.sidebar.prefs";

const EMPTY: SidebarPrefs = { pinned: [], archived: [], scope: "workspace" };

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function emptyPrefs(): SidebarPrefs {
  return { pinned: [], archived: [], scope: EMPTY.scope };
}

/** Parses persisted JSON defensively; malformed values fall back to defaults. */
export function parseSidebarPrefs(raw: string | null): SidebarPrefs {
  if (!raw) {
    return emptyPrefs();
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SidebarPrefs> | null;
    if (!parsed || typeof parsed !== "object") {
      return emptyPrefs();
    }
    return {
      pinned: uniqueStrings(parsed.pinned),
      archived: uniqueStrings(parsed.archived),
      scope: parsed.scope === "all" ? "all" : "workspace",
    };
  } catch {
    return emptyPrefs();
  }
}

/** Reads prefs from localStorage, tolerating storage being unavailable. */
export function loadSidebarPrefs(): SidebarPrefs {
  if (typeof localStorage === "undefined") {
    return emptyPrefs();
  }
  try {
    return parseSidebarPrefs(localStorage.getItem(STORAGE_KEY));
  } catch {
    return emptyPrefs();
  }
}

/** Persists prefs; failures are ignored so the sidebar keeps working. */
export function saveSidebarPrefs(prefs: SidebarPrefs): void {
  if (typeof localStorage === "undefined") {
    return;
  }
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        pinned: uniqueStrings(prefs.pinned),
        archived: uniqueStrings(prefs.archived),
        scope: prefs.scope === "all" ? "all" : "workspace",
      }),
    );
  } catch {
    // Storage can be unavailable; pins still work for this session.
  }
}

/** Adds the id when absent, removes it when present. */
export function toggleId(ids: string[], id: string): string[] {
  return ids.includes(id)
    ? ids.filter((value) => value !== id)
    : [...ids, id];
}
