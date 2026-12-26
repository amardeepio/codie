import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadSidebarPrefs,
  parseSidebarPrefs,
  saveSidebarPrefs,
  toggleId,
} from "./sidebarPrefs";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sidebar preferences", () => {
  it("falls back to defaults for missing or malformed data", () => {
    expect(parseSidebarPrefs(null)).toEqual({
      pinned: [],
      archived: [],
      scope: "workspace",
    });
    expect(parseSidebarPrefs("{not json")).toEqual({
      pinned: [],
      archived: [],
      scope: "workspace",
    });
  });

  it("deduplicates ids and validates the scope", () => {
    const parsed = parseSidebarPrefs(
      JSON.stringify({
        pinned: ["a", "a", "", 3, "b"],
        archived: ["c", "c"],
        scope: "all",
      }),
    );
    expect(parsed.pinned).toEqual(["a", "b"]);
    expect(parsed.archived).toEqual(["c"]);
    expect(parsed.scope).toBe("all");
    expect(parseSidebarPrefs('{"scope":"nope"}').scope).toBe("workspace");
  });

  it("toggles ids without duplicates", () => {
    expect(toggleId([], "a")).toEqual(["a"]);
    expect(toggleId(["a"], "a")).toEqual([]);
    expect(toggleId(["a", "b"], "c")).toEqual(["a", "b", "c"]);
  });

  it("round-trips through localStorage", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });

    saveSidebarPrefs({ pinned: ["a", "a"], archived: ["b"], scope: "all" });
    expect(loadSidebarPrefs()).toEqual({
      pinned: ["a"],
      archived: ["b"],
      scope: "all",
    });
  });
});
