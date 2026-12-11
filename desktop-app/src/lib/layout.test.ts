import { beforeEach, describe, expect, it } from "vitest";
import { fitLayout, loadPaneLayout, savePaneLayout } from "./layout";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: memoryStorage(),
  });
});

describe("fitLayout", () => {
  it("gives a lone pane the full space", () => {
    expect(fitLayout({ chat: 70, right: 30 }, ["chat"])).toEqual({ chat: 100 });
    expect(fitLayout({}, [])).toEqual({});
  });

  it("keeps stored ratios for visible panes", () => {
    const layout = fitLayout({ changes: 40, files: 60 }, ["changes", "files"]);
    expect(layout.changes).toBeCloseTo(40);
    expect(layout.files).toBeCloseTo(60);
  });

  it("splits space with panes that have no stored size", () => {
    const layout = fitLayout({ changes: 50, files: 50 }, ["changes", "files", "inspector"]);
    expect(layout.changes).toBeCloseTo(100 / 3);
    expect(layout.files).toBeCloseTo(100 / 3);
    expect(layout.inspector).toBeCloseTo(100 / 3);
    expect(Object.values(layout).reduce((total, size) => total + size, 0)).toBeCloseTo(100);
  });
});

describe("pane layout persistence", () => {
  it("falls back to the legacy inspector preference", () => {
    localStorage.setItem("codie.details", "closed");
    const layout = loadPaneLayout("main");
    expect(layout.panes.inspector).toBe(false);
    expect(layout.panes.files).toBe(false);
  });

  it("round-trips visibility and sizes", () => {
    const layout = loadPaneLayout("main");
    layout.panes.files = true;
    layout.panes.terminal = true;
    layout.sizes.right.files = 62;
    savePaneLayout("main", layout);

    const loaded = loadPaneLayout("main");
    expect(loaded.panes.files).toBe(true);
    expect(loaded.panes.terminal).toBe(true);
    expect(loaded.sizes.right.files).toBe(62);
  });

  it("round-trips the sidebar width and clamps hostile values", () => {
    const layout = loadPaneLayout("main");
    expect(layout.sidebarWidth).toBe(240);

    layout.sidebarWidth = 320;
    savePaneLayout("main", layout);
    expect(loadPaneLayout("main").sidebarWidth).toBe(320);

    localStorage.setItem(
      "codie.panes.v2.main",
      JSON.stringify({ sidebarWidth: 5000 }),
    );
    expect(loadPaneLayout("main").sidebarWidth).toBe(480);

    localStorage.setItem(
      "codie.panes.v2.main",
      JSON.stringify({ sidebarWidth: "wide" }),
    );
    expect(loadPaneLayout("main").sidebarWidth).toBe(240);
  });

  it("ignores malformed stored sizes", () => {
    localStorage.setItem(
      "codie.panes.v2.main",
      JSON.stringify({
        panes: { changes: true, files: "yes" },
        sizes: { right: { changes: -5, files: "wide" } },
      }),
    );
    const layout = loadPaneLayout("main");
    expect(layout.panes.changes).toBe(true);
    expect(layout.panes.files).toBe(false);
    expect(layout.sizes.right.changes).toBe(40);
  });
});
