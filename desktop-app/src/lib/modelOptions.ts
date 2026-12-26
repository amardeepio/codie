import type { CatalogModel } from "./ipc";

/** One selectable model in the Settings model picker. */
export interface ModelOption {
  id: string;
  name: string;
}

/**
 * Builds the model options for one provider.
 *
 * The full catalog can contain duplicate ids (for example a bundled entry and
 * a refreshed remote entry), so keep the first occurrence. The currently
 * selected id is always included, using its catalog display name when another
 * provider's copy is the only match, rather than silently dropping it from the
 * select.
 */
export function modelOptionsFor(
  models: CatalogModel[],
  provider: string,
  selectedId: string,
): ModelOption[] {
  const options: ModelOption[] = [];
  const seen = new Set<string>();
  for (const entry of models) {
    if (entry.provider !== provider || seen.has(entry.id)) {
      continue;
    }
    seen.add(entry.id);
    options.push({ id: entry.id, name: entry.name || entry.id });
  }
  if (selectedId && !seen.has(selectedId)) {
    const match =
      models.find((entry) => entry.provider === provider && entry.id === selectedId) ??
      models.find((entry) => entry.id === selectedId);
    options.unshift({ id: selectedId, name: match?.name || selectedId });
  }
  return options;
}
