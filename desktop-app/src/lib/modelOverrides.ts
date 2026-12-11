/**
 * Per-workspace provider and model overrides.
 *
 * `config.toml` is global, so a model chosen for one workspace would otherwise
 * become the default for every other tab and for the CLI. An override keeps the
 * choice with the workspace: the bridge passes it to the sidecar as
 * `--provider` / `--model`, and nothing is written to `config.toml`.
 */

export interface ModelOverride {
  provider: string;
  model: string;
}

/**
 * Where a provider/model selection is recorded.
 *
 * `default` writes the global `config.toml`, which every tab and the CLI share.
 * `workspace` keeps it with the workspace and passes it to that tab's sidecar.
 */
export type ModelScope = "default" | "workspace";

const PREFIX = "codie.model.override:";

/** Storage key for one workspace. */
export function overrideKey(workspace: string): string {
  return `${PREFIX}${workspace.trim()}`;
}

function isOverride(value: unknown): value is ModelOverride {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<ModelOverride>;
  return (
    typeof candidate.provider === "string" &&
    candidate.provider.trim().length > 0 &&
    typeof candidate.model === "string" &&
    candidate.model.trim().length > 0
  );
}

/** Reads the override for a workspace, or null when it has none. */
export function loadModelOverride(workspace: string): ModelOverride | null {
  const target = workspace.trim();
  if (!target) {
    return null;
  }
  try {
    const raw = localStorage.getItem(overrideKey(target));
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isOverride(parsed)) {
      return null;
    }
    return { provider: parsed.provider.trim(), model: parsed.model.trim() };
  } catch {
    // Storage may be unavailable or hold a stale shape; treat it as no override.
    return null;
  }
}

/** Stores the override for a workspace. */
export function saveModelOverride(workspace: string, override: ModelOverride): void {
  const target = workspace.trim();
  if (!target || !isOverride(override)) {
    return;
  }
  try {
    localStorage.setItem(
      overrideKey(target),
      JSON.stringify({ provider: override.provider.trim(), model: override.model.trim() }),
    );
  } catch {
    // Storage may be unavailable; the running session still has the override.
  }
}

/** Drops the override, so the workspace follows `config.toml` again. */
export function clearModelOverride(workspace: string): void {
  const target = workspace.trim();
  if (!target) {
    return;
  }
  try {
    localStorage.removeItem(overrideKey(target));
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

/** True when the two selections name the same provider and model. */
export function sameSelection(a: ModelOverride | null, b: ModelOverride | null): boolean {
  if (!a || !b) {
    return a === b;
  }
  return a.provider === b.provider && a.model === b.model;
}
