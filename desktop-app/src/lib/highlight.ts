// Syntax highlighting is isolated in this module so Shiki and its grammars
// load as a separate chunk on first use. The WASM engine is used because the
// macOS 13 WebKit baseline does not support every regex feature Shiki's
// JavaScript engine relies on.

import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import themeDark from "shiki/themes/github-dark.mjs";
import themeLight from "shiki/themes/github-light.mjs";
import bash from "shiki/langs/bash.mjs";
import css from "shiki/langs/css.mjs";
import diff from "shiki/langs/diff.mjs";
import go from "shiki/langs/go.mjs";
import html from "shiki/langs/html.mjs";
import java from "shiki/langs/java.mjs";
import javascript from "shiki/langs/javascript.mjs";
import json from "shiki/langs/json.mjs";
import markdown from "shiki/langs/markdown.mjs";
import python from "shiki/langs/python.mjs";
import rust from "shiki/langs/rust.mjs";
import sql from "shiki/langs/sql.mjs";
import toml from "shiki/langs/toml.mjs";
import tsx from "shiki/langs/tsx.mjs";
import typescript from "shiki/langs/typescript.mjs";
import yaml from "shiki/langs/yaml.mjs";

const MAX_HIGHLIGHT_CHARS = 40_000;

const ALIASES: Record<string, string> = {
  ts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  yml: "yaml",
  md: "markdown",
  golang: "go",
};

const LANGUAGE_NAMES = new Set([
  "bash",
  "css",
  "diff",
  "go",
  "html",
  "java",
  "javascript",
  "json",
  "markdown",
  "python",
  "rust",
  "sql",
  "toml",
  "tsx",
  "typescript",
  "yaml",
]);

const LANGUAGES = [
  bash,
  css,
  diff,
  go,
  html,
  java,
  javascript,
  json,
  markdown,
  python,
  rust,
  sql,
  toml,
  tsx,
  typescript,
  yaml,
];

let highlighter: Promise<HighlighterCore> | null = null;
let unavailable = false;

function load(): Promise<HighlighterCore> {
  highlighter ??= createHighlighterCore({
    themes: [themeDark, themeLight],
    langs: LANGUAGES,
    engine: createOnigurumaEngine(import("shiki/wasm")),
  }).catch((error: unknown) => {
    unavailable = true;
    throw error;
  });
  return highlighter;
}

function resolveLanguage(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const value = raw.toLowerCase();
  const resolved = ALIASES[value] ?? value;
  return LANGUAGE_NAMES.has(resolved) ? resolved : null;
}

/** Returns highlighted HTML, or null when the language is unknown. */
export async function highlightCode(
  code: string,
  language: string | null,
  dark: boolean,
): Promise<string | null> {
  const lang = resolveLanguage(language);
  if (!lang || unavailable || code.length > MAX_HIGHLIGHT_CHARS) {
    return null;
  }
  try {
    const instance = await load();
    return instance.codeToHtml(code, {
      lang,
      theme: dark ? "github-dark" : "github-light",
    });
  } catch {
    return null;
  }
}
