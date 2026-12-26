import { BUILTIN_THEME_PALETTES } from "./builtinThemes.generated";

export interface ThemePalette {
  name: string;
  colors: Record<string, string>;
}

export const THEME_STORAGE_KEY = "codie.theme";

// Re-exported so callers can seed state before the sidecar sends its palettes.
export { BUILTIN_THEME_PALETTES };

/// Maps codie's semantic theme tokens onto the app's CSS variables.
const VARIABLE_MAP: Record<string, string[]> = {
  background: ["--bg"],
  surface: ["--bg-raised"],
  surface_alt: ["--panel", "--bg-input"],
  foreground: ["--text"],
  muted: ["--text-muted", "--text-faint"],
  primary: ["--accent", "--accent-strong"],
  secondary: ["--secondary"],
  accent: ["--accent-2"],
  error: ["--danger"],
  success: ["--success"],
  warning: ["--warning"],
  info: ["--info"],
  diff_add: ["--diff-add"],
  diff_del: ["--diff-del"],
  border: ["--border"],
  border_active: ["--border-strong"],
  border_subtle: ["--border-subtle"],
  heading: ["--md-heading"],
  link: ["--md-link"],
  code: ["--md-code"],
  strong: ["--md-strong"],
  emphasis: ["--md-emphasis"],
  quote: ["--md-quote"],
  list: ["--md-list"],
  list_enum: ["--md-list-enum"],
  rule: ["--md-rule"],
};

export function resolveThemeName(name: string, systemDark: boolean): string {
  if (name !== "system") {
    return name;
  }
  return systemDark ? "dark" : "light";
}

export function storedThemeName(): string {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) ?? "system";
  } catch {
    return "system";
  }
}

export function systemPrefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

/// Merges palettes from the sidecar over the local ones, replacing built-ins
/// by name while keeping any local palette the sidecar did not send.
export function mergeThemePalettes(
  current: readonly ThemePalette[],
  incoming: readonly ThemePalette[],
): ThemePalette[] {
  const merged = new Map(current.map((theme) => [theme.name, theme]));
  for (const theme of incoming) {
    merged.set(theme.name, theme);
  }
  return [...merged.values()];
}

export function resolveThemePalette(
  name: string,
  themes: readonly ThemePalette[],
  systemDark: boolean,
): { resolved: string; theme: ThemePalette | undefined } {
  const resolved = resolveThemeName(name, systemDark);
  return {
    resolved,
    theme:
      themes.find((candidate) => candidate.name === resolved) ??
      themes.find((candidate) => candidate.name === "dark"),
  };
}

/// Applies the saved theme before React mounts so the window does not paint
/// the dark CSS fallback while the sidecar is still starting.
export function applyStoredTheme(): void {
  applyTheme(storedThemeName(), BUILTIN_THEME_PALETTES, systemPrefersDark());
}

export function applyTheme(name: string, themes: readonly ThemePalette[], systemDark: boolean) {
  const { resolved, theme } = resolveThemePalette(name, themes, systemDark);
  const root = document.documentElement;

  if (!theme) {
    // Keep the built-in CSS fallbacks until the sidecar sends palettes.
    return;
  }

  for (const [token, variables] of Object.entries(VARIABLE_MAP)) {
    const value = theme.colors[token];
    if (!value) {
      continue;
    }
    for (const variable of variables) {
      root.style.setProperty(variable, value);
    }
  }

  const accent = theme.colors.primary ?? "#f08a4b";
  const dark = isDark(theme.colors.background);
  root.style.setProperty("--accent-soft", withAlpha(accent, 0.14));
  root.style.setProperty("--accent-border", withAlpha(accent, 0.45));
  root.style.setProperty(
    "--diff-add-soft",
    withAlpha(theme.colors.diff_add ?? "#4fd6be", 0.12),
  );
  root.style.setProperty(
    "--diff-del-soft",
    withAlpha(theme.colors.diff_del ?? "#c53b53", 0.14),
  );
  root.style.setProperty(
    "--overlay-soft",
    dark ? "rgba(255, 255, 255, 0.035)" : "rgba(0, 0, 0, 0.04)",
  );
  root.style.setProperty(
    "--overlay",
    dark ? "rgba(255, 255, 255, 0.05)" : "rgba(0, 0, 0, 0.06)",
  );
  root.style.setProperty("--on-accent", isDark(accent) ? "#ffffff" : "#1a1006");
  root.dataset.theme = resolved;
  root.style.colorScheme = dark ? "dark" : "light";
}

export function isDark(hex: string | undefined): boolean {
  const rgb = parseHex(hex);
  if (!rgb) {
    return true;
  }
  const [red, green, blue] = rgb;
  const luminance = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
  return luminance < 0.5;
}

export function withAlpha(hex: string, alpha: number): string {
  const rgb = parseHex(hex);
  if (!rgb) {
    return `rgba(240, 138, 75, ${alpha})`;
  }
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

function parseHex(hex: string | undefined): [number, number, number] | null {
  if (!hex) {
    return null;
  }
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) {
    return null;
  }
  const value = Number.parseInt(match[1], 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}
