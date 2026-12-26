/** Live handle implemented by one editable settings pane. */
export interface PaneSaveHandle {
  dirty: () => boolean;
  save: () => Promise<boolean>;
}

/** Stable ref updated on every render of an editable pane. */
export interface PaneSaveRef {
  current: PaneSaveHandle;
}

/**
 * Tracks the editable settings panes that are currently mounted so the sheet's
 * Done button can commit every pending edit before closing.
 */
export interface SettingsSaveRegistry {
  register: (id: string, handle: PaneSaveRef) => () => void;
  hasDirty: () => boolean;
  saveDirty: () => Promise<boolean>;
}

export function createSettingsSaveRegistry(): SettingsSaveRegistry {
  const entries = new Map<string, PaneSaveRef>();
  return {
    register(id, handle) {
      entries.set(id, handle);
      return () => {
        if (entries.get(id) === handle) {
          entries.delete(id);
        }
      };
    },
    hasDirty() {
      for (const handle of entries.values()) {
        if (handle.current.dirty()) {
          return true;
        }
      }
      return false;
    },
    async saveDirty() {
      for (const handle of entries.values()) {
        if (!handle.current.dirty()) {
          continue;
        }
        const saved = await handle.current.save();
        if (!saved) {
          return false;
        }
      }
      return true;
    },
  };
}
