export interface EditorSelection {
  /** First line of the selection, 1-based. */
  startLine: number;
  /** Last line of the selection, 1-based. */
  endLine: number;
  /** Selected text; empty when nothing is selected. */
  text: string;
}

const MAX_SELECTION_CHARS = 8000;

const FENCE_LANGUAGES: Record<string, string> = {
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "jsx",
  ts: "ts",
  tsx: "tsx",
  rs: "rust",
  json: "json",
  jsonc: "jsonc",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  vue: "vue",
  svelte: "svelte",
  py: "python",
  md: "md",
  mdx: "mdx",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "fish",
};

/** Markdown fence language for a path, or its bare extension when unknown. */
export function fenceLanguage(path: string): string {
  const name = path.split("/").pop()?.toLowerCase() ?? "";
  if (name === "dockerfile") {
    return "dockerfile";
  }
  const extension = name.includes(".") ? (name.split(".").pop() ?? "") : "";
  return FENCE_LANGUAGES[extension] ?? extension;
}

function rangeLabel(selection: EditorSelection): string {
  return selection.startLine === selection.endLine
    ? `line ${selection.startLine}`
    : `lines ${selection.startLine}-${selection.endLine}`;
}

/**
 * Prompt seeded into the composer when the user asks about the editor. Ends
 * with a blank line so the user can type their question before sending.
 */
export function buildAskPrompt(path: string, selection: EditorSelection | null): string {
  if (!selection || !selection.text.trim()) {
    return `Please help me with \`${path}\`:\n\n`;
  }
  const text =
    selection.text.length > MAX_SELECTION_CHARS
      ? `${selection.text.slice(0, MAX_SELECTION_CHARS)}\n… (truncated)`
      : selection.text;
  return `Please help me with this selection from \`${path}\` (${rangeLabel(selection)}):\n\n\`\`\`${fenceLanguage(path)}\n${text}\n\`\`\`\n\n`;
}

/** `@path` mention the composer expands, quoted when the path needs it. */
export function mentionPath(path: string): string {
  if (!/[\s"']/.test(path)) {
    return `@${path}`;
  }
  if (!path.includes('"')) {
    return `@"${path}"`;
  }
  if (!path.includes("'")) {
    return `@'${path}'`;
  }
  return `@${path}`;
}

/** `path` or `path:start-end` for copy-to-clipboard. */
export function pathReference(path: string, selection: EditorSelection | null): string {
  if (!selection || !selection.text) {
    return path;
  }
  return selection.startLine === selection.endLine
    ? `${path}:${selection.startLine}`
    : `${path}:${selection.startLine}-${selection.endLine}`;
}
