/** Persisted Files-tree state, scoped to one workspace. */
export interface FilesSession {
  expanded: string[];
  showIgnored: boolean;
}

/** Persisted editor tabs for the main-area editor, scoped to one workspace. */
export interface EditorSession {
  paths: string[];
  activePath: string | null;
  /** Whether the Chat tab, rather than a file, was visible. */
  showChat: boolean;
  /** Soft-wrap long lines in the editor. */
  wordWrap: boolean;
}

const FILES_PREFIX = "codie.files.session.";
const EDITOR_PREFIX = "codie.editor.session.";

function filesKey(workspace: string): string {
  return `${FILES_PREFIX}${encodeURIComponent(workspace)}`;
}

function editorKey(workspace: string): string {
  return `${EDITOR_PREFIX}${encodeURIComponent(workspace)}`;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function loadFilesSession(workspace: string): FilesSession | null {
  if (!workspace) {
    return null;
  }
  try {
    const raw = localStorage.getItem(filesKey(workspace));
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed) {
      return null;
    }
    return {
      expanded: stringList(parsed.expanded),
      showIgnored: parsed.showIgnored === true,
    };
  } catch {
    return null;
  }
}

export function saveFilesSession(workspace: string, session: FilesSession): void {
  if (!workspace) {
    return;
  }
  try {
    localStorage.setItem(filesKey(workspace), JSON.stringify(session));
  } catch {
    // Storage can be full or disabled; the pane still works without it.
  }
}

/**
 * Reads editor tabs. Before the editor moved to the main area, open files were
 * stored alongside the tree, so fall back to that shape once for migration.
 */
export function loadEditorSession(workspace: string): EditorSession | null {
  if (!workspace) {
    return null;
  }
  try {
    const raw =
      localStorage.getItem(editorKey(workspace)) ??
      localStorage.getItem(filesKey(workspace));
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || !Array.isArray(parsed.paths)) {
      return null;
    }
    const activePath = typeof parsed.activePath === "string" ? parsed.activePath : null;
    return {
      paths: stringList(parsed.paths),
      activePath,
      showChat: typeof parsed.showChat === "boolean" ? parsed.showChat : activePath === null,
      wordWrap: parsed.wordWrap === true,
    };
  } catch {
    return null;
  }
}

export function saveEditorSession(workspace: string, session: EditorSession): void {
  if (!workspace) {
    return;
  }
  try {
    localStorage.setItem(editorKey(workspace), JSON.stringify(session));
  } catch {
    // Storage can be full or disabled; the editor still works without it.
  }
}

export function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
