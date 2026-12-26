import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_THEME_PALETTES,
  THEME_STORAGE_KEY,
  applyStoredTheme,
  mergeThemePalettes,
  resolveThemePalette,
  storedThemeName,
} from "./theme";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("theme palettes", () => {
  it("ships every built-in palette with colors", () => {
    const names = BUILTIN_THEME_PALETTES.map((theme) => theme.name);
    expect(names).toContain("dark");
    expect(names).toContain("light");
    expect(names).not.toContain("system");
    for (const theme of BUILTIN_THEME_PALETTES) {
      expect(theme.colors.background).toMatch(/^#[0-9a-f]{6}$/);
      expect(theme.colors.foreground).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it("resolves system to light or dark from the OS preference", () => {
    expect(resolveThemePalette("system", BUILTIN_THEME_PALETTES, false)).toMatchObject({
      resolved: "light",
      theme: { name: "light" },
    });
    expect(resolveThemePalette("system", BUILTIN_THEME_PALETTES, true)).toMatchObject({
      resolved: "dark",
      theme: { name: "dark" },
    });
  });

  it("uses the saved named theme and falls back to dark for unknown names", () => {
    expect(resolveThemePalette("nord", BUILTIN_THEME_PALETTES, true).theme?.name).toBe("nord");
    expect(resolveThemePalette("missing", BUILTIN_THEME_PALETTES, true).theme?.name).toBe("dark");
  });

  it("merges sidecar palettes over the local ones", () => {
    const merged = mergeThemePalettes(BUILTIN_THEME_PALETTES, [
      {
        name: "light",
        colors: { background: "#fefefe", foreground: "#111111" },
      },
      {
        name: "custom",
        colors: { background: "#123456", foreground: "#abcdef" },
      },
    ]);
    expect(merged.find((theme) => theme.name === "light")?.colors.background).toBe("#fefefe");
    expect(merged.find((theme) => theme.name === "custom")?.colors.foreground).toBe("#abcdef");
    expect(merged.find((theme) => theme.name === "dark")).toBeDefined();
  });

  it("reads the stored theme name with a system fallback", () => {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => (key === THEME_STORAGE_KEY ? "gruvbox" : null),
    });
    expect(storedThemeName()).toBe("gruvbox");

    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    expect(storedThemeName()).toBe("system");
  });

  it("applies the stored theme synchronously without the sidecar", () => {
    const properties = new Map<string, string>();
    const root = {
      style: {
        setProperty: (name: string, value: string) => properties.set(name, value),
        colorScheme: "",
      },
      dataset: {} as Record<string, string>,
    };
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => (key === THEME_STORAGE_KEY ? "light" : null),
    });
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal("document", { documentElement: root });

    applyStoredTheme();

    expect(properties.get("--bg")).toBe("#ffffff");
    expect(root.dataset.theme).toBe("light");
    expect(root.style.colorScheme).toBe("light");
  });
});
