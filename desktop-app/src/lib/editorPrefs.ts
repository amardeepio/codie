import type { SaveCleanup } from "./editorText";

export interface EditorPrefs {
  /** Strip trailing spaces/tabs from every line when saving. */
  trimOnSave: boolean;
  /** Add a final newline when a non-empty file lacks one. */
  finalNewlineOnSave: boolean;
}

const STORAGE_KEY = "codie.editor.prefs";

const DEFAULTS: EditorPrefs = {
  trimOnSave: false,
  finalNewlineOnSave: true,
};

export function loadEditorPrefs(): EditorPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULTS };
    }
    const parsed = JSON.parse(raw) as Partial<EditorPrefs> | null;
    return {
      trimOnSave:
        typeof parsed?.trimOnSave === "boolean" ? parsed.trimOnSave : DEFAULTS.trimOnSave,
      finalNewlineOnSave:
        typeof parsed?.finalNewlineOnSave === "boolean"
          ? parsed.finalNewlineOnSave
          : DEFAULTS.finalNewlineOnSave,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveEditorPrefs(prefs: EditorPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Storage can be full or disabled; saving still works.
  }
}

export function getSaveCleanup(): SaveCleanup {
  const prefs = loadEditorPrefs();
  return {
    trimTrailingWhitespace: prefs.trimOnSave,
    ensureFinalNewline: prefs.finalNewlineOnSave,
  };
}
