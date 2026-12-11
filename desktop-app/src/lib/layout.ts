import { useCallback, useEffect, useState, type SetStateAction } from "react";

export type PaneId = "changes" | "files" | "inspector" | "terminal";

export type PaneVisibility = Record<PaneId, boolean>;

export interface PaneSizes {
  /** Chat and the right-hand pane stack. */
  horizontal: Record<string, number>;
  /** Main area and the bottom terminal. */
  vertical: Record<string, number>;
  /** Changes, files, and inspector stacked on the right. */
  right: Record<string, number>;
}

export interface PaneLayoutState {
  panes: PaneVisibility;
  sizes: PaneSizes;
  /** Sidebar width in pixels; the shell panel restores it on reload. */
  sidebarWidth: number;
}

/** Right-stack order, top to bottom. The terminal sits below the main area. */
export const RIGHT_PANE_ORDER: readonly PaneId[] = ["changes", "files", "inspector"];

export const SIDEBAR_DEFAULT_WIDTH = 240;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 480;

function clampSidebarWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SIDEBAR_DEFAULT_WIDTH;
  }
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, value));
}

const STORAGE_VERSION = 2;

function storageKey(windowLabel: string): string {
  return `codie.panes.v${STORAGE_VERSION}.${windowLabel}`;
}

function legacyInspectorOpen(): boolean {
  try {
    return localStorage.getItem("codie.details") !== "closed";
  } catch {
    return true;
  }
}

export function defaultPaneLayout(): PaneLayoutState {
  return {
    panes: {
      changes: false,
      files: false,
      inspector: legacyInspectorOpen(),
      terminal: false,
    },
    sizes: {
      horizontal: { chat: 68, right: 32 },
      vertical: { main: 72, terminal: 28 },
      right: { changes: 40, files: 35, inspector: 25 },
    },
    sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function loadPaneLayout(windowLabel: string): PaneLayoutState {
  const fallback = defaultPaneLayout();
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(storageKey(windowLabel));
  } catch {
    return fallback;
  }
  if (!raw) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PaneLayoutState> | null;
    if (!parsed || typeof parsed !== "object") {
      return fallback;
    }
    const panes = { ...fallback.panes };
    for (const pane of Object.keys(panes) as PaneId[]) {
      if (typeof parsed.panes?.[pane] === "boolean") {
        panes[pane] = parsed.panes[pane];
      }
    }
    const sizes: PaneSizes = { ...fallback.sizes };
    for (const group of Object.keys(sizes) as (keyof PaneSizes)[]) {
      const stored = parsed.sizes?.[group];
      if (!stored || typeof stored !== "object") {
        continue;
      }
      const clean: Record<string, number> = {};
      for (const [id, value] of Object.entries(stored)) {
        const size = finiteNumber(value);
        if (size !== null) {
          clean[id] = size;
        }
      }
      if (Object.keys(clean).length > 0) {
        sizes[group] = { ...sizes[group], ...clean };
      }
    }
    return { panes, sizes, sidebarWidth: clampSidebarWidth(parsed.sidebarWidth) };
  } catch {
    return fallback;
  }
}

export function savePaneLayout(windowLabel: string, layout: PaneLayoutState): void {
  try {
    localStorage.setItem(storageKey(windowLabel), JSON.stringify(layout));
  } catch {
    // Storage may be unavailable; the in-memory layout still works.
  }
}

function sameSizes(left: Record<string, number>, right: Record<string, number>): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  return leftKeys.every((key) => Math.abs((left[key] ?? 0) - (right[key] ?? 0)) < 1e-6);
}

/** Fills a stored layout so the visible panes sum to 100 without losing ratios. */
export function fitLayout(
  stored: Record<string, number>,
  ids: readonly string[],
): Record<string, number> {
  if (ids.length === 0) {
    return {};
  }
  if (ids.length === 1) {
    return { [ids[0]]: 100 };
  }
  const known = ids.filter((id) => finiteNumber(stored[id]) !== null && stored[id] > 0);
  const missing = ids.filter((id) => !known.includes(id));
  const missingShare = (100 / ids.length) * missing.length;
  const knownTotal = known.reduce((total, id) => total + (finiteNumber(stored[id]) ?? 0), 0);
  const layout: Record<string, number> = {};
  for (const id of missing) {
    layout[id] = 100 / ids.length;
  }
  if (known.length === 0) {
    for (const id of ids) {
      layout[id] = 100 / ids.length;
    }
    return layout;
  }
  const available = 100 - missingShare;
  for (const id of known) {
    const share = knownTotal > 0 ? (finiteNumber(stored[id]) ?? 0) / knownTotal : 1 / known.length;
    layout[id] = share * available;
  }
  return layout;
}

export interface PaneLayoutController {
  layout: PaneLayoutState;
  setPane: (pane: PaneId, value: SetStateAction<boolean>) => void;
  togglePane: (pane: PaneId) => void;
  setSizes: (group: keyof PaneSizes, sizes: Record<string, number>) => void;
  setSidebarWidth: (width: number) => void;
  reset: () => void;
}

export function usePaneLayout(windowLabel: string): PaneLayoutController {
  const [layout, setLayout] = useState<PaneLayoutState>(() => loadPaneLayout(windowLabel));

  useEffect(() => {
    savePaneLayout(windowLabel, layout);
  }, [layout, windowLabel]);

  const setPane = useCallback((pane: PaneId, value: SetStateAction<boolean>) => {
    setLayout((current) => {
      const next = typeof value === "function" ? value(current.panes[pane]) : value;
      if (next === current.panes[pane]) {
        return current;
      }
      return { ...current, panes: { ...current.panes, [pane]: next } };
    });
  }, []);

  const togglePane = useCallback((pane: PaneId) => {
    setLayout((current) => ({
      ...current,
      panes: { ...current.panes, [pane]: !current.panes[pane] },
    }));
  }, []);

  const setSizes = useCallback((group: keyof PaneSizes, sizes: Record<string, number>) => {
    setLayout((current) => {
      const merged = { ...current.sizes[group], ...sizes };
      return sameSizes(current.sizes[group], merged)
        ? current
        : { ...current, sizes: { ...current.sizes, [group]: merged } };
    });
  }, []);

  const setSidebarWidth = useCallback((width: number) => {
    const next = clampSidebarWidth(width);
    setLayout((current) =>
      current.sidebarWidth === next ? current : { ...current, sidebarWidth: next },
    );
  }, []);

  const reset = useCallback(() => {
    setLayout(defaultPaneLayout());
  }, []);

  return { layout, setPane, togglePane, setSizes, setSidebarWidth, reset };
}
