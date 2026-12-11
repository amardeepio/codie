export type Eol = "\n" | "\r\n";

export interface IndentInfo {
  tabs: boolean;
  width: number;
}

export interface SaveCleanup {
  trimTrailingWhitespace: boolean;
  ensureFinalNewline: boolean;
}

/** Returns the dominant line ending. Mixed files favor CRLF only when it wins. */
export function detectEol(text: string): Eol {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

/** Normalizes CRLF and lone CR to LF for the editor document. */
export function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function applyEol(text: string, eol: Eol): string {
  return eol === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text.replace(/\r\n/g, "\n");
}

function greatestCommonDivisor(left: number, right: number): number {
  let a = Math.abs(left);
  let b = Math.abs(right);
  while (b > 0) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a;
}

/**
 * Infers tabs versus spaces and the unit width from leading indentation. Uses
 * the greatest common divisor so nested blocks (2, 4, 6) resolve to 2.
 */
export function detectIndent(text: string): IndentInfo {
  let tabLines = 0;
  let spaceLines = 0;
  const widths: number[] = [];
  const lines = text.split("\n", 600);
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    const match = /^([ \t]+)/.exec(line);
    if (!match) {
      continue;
    }
    const whitespace = match[1];
    if (whitespace.includes("\t")) {
      tabLines += 1;
      continue;
    }
    spaceLines += 1;
    if (whitespace.length > 0) {
      widths.push(whitespace.length);
    }
  }
  if (tabLines > spaceLines) {
    return { tabs: true, width: 4 };
  }
  if (widths.length === 0) {
    return { tabs: false, width: 2 };
  }
  const width = widths.reduce(greatestCommonDivisor);
  return { tabs: false, width: width >= 2 && width <= 8 ? width : 4 };
}

/** Applies optional whitespace cleanup before writing a file. */
export function cleanForSave(text: string, cleanup: SaveCleanup): string {
  let next = text;
  if (cleanup.trimTrailingWhitespace) {
    next = next.replace(/[ \t]+$/gm, "");
  }
  if (cleanup.ensureFinalNewline && next.length > 0 && !next.endsWith("\n")) {
    next += "\n";
  }
  return next;
}

const LANGUAGE_LABELS: Record<string, string> = {
  js: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  tsx: "TSX",
  rs: "Rust",
  json: "JSON",
  jsonc: "JSON with comments",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  html: "HTML",
  htm: "HTML",
  vue: "Vue",
  svelte: "Svelte",
  py: "Python",
  md: "Markdown",
  mdx: "MDX",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  fish: "Shell",
  dockerfile: "Dockerfile",
};

export function languageLabel(path: string): string {
  const name = path.split("/").pop()?.toLowerCase() ?? "";
  if (name === "dockerfile") {
    return "Dockerfile";
  }
  const extension = name.includes(".") ? name.split(".").pop() ?? "" : "";
  return LANGUAGE_LABELS[extension] ?? "Plain text";
}

/** True for Markdown documents that the preview can render. */
export function isMarkdownPath(path: string): boolean {
  const name = path.split("/").pop()?.toLowerCase() ?? "";
  const extension = name.includes(".") ? (name.split(".").pop() ?? "") : "";
  return extension === "md" || extension === "mdx" || extension === "markdown";
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
