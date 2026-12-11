/**
 * Chat models emit LaTeX with `\(...\)` (inline) and `\[...\]` (display)
 * delimiters, which `remark-math` does not understand — it only parses
 * `$...$` and `$$...$$`. This rewrites those delimiters before markdown
 * parsing while leaving fenced code blocks and inline code spans untouched.
 */

const PLACEHOLDER = "\u0000";

/// Rewrites `\(...\)`, `\[...\]`, and single-line `$$...$$` so KaTeX can
/// render them. Code is stashed first so its contents are never rewritten.
export function normalizeMathDelimiters(source: string): string {
  if (
    !source.includes("\\(") &&
    !source.includes("\\[") &&
    !source.includes("$$")
  ) {
    return source;
  }

  const { masked, blocks } = maskCode(source);
  const normalized = masked
    .replace(/\\\[([\s\S]*?)\\\]/g, (_match, body: string) => `$$\n${body.trim()}\n$$`)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_match, body: string) => `$${body.trim()}$`)
    // Flow math written on one line (`$$x=y$$`) parses as inline math in
    // remark-math, so expand it into the canonical multi-line form.
    .replace(
      /^([ \t]*)\$\$((?:(?!\$\$)[\s\S])+?)\$\$[ \t]*$/gm,
      (_match, indent: string, body: string) => `${indent}$$\n${body.trim()}\n$$`,
    );

  return normalized.replace(
    new RegExp(`${PLACEHOLDER}(\\d+)${PLACEHOLDER}`, "g"),
    (_match, index: string) => blocks[Number(index)] ?? "",
  );
}

function maskCode(source: string): { masked: string; blocks: string[] } {
  const blocks: string[] = [];
  let masked = "";
  let index = 0;

  while (index < source.length) {
    const atLineStart = index === 0 || source[index - 1] === "\n";

    if (atLineStart) {
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(source.slice(index));
      if (fence) {
        const end = findFenceEnd(source, index, fence[1]);
        masked += pushBlock(blocks, source.slice(index, end));
        index = end;
        continue;
      }
    }

    if (source[index] === "`") {
      let run = 1;
      while (source[index + run] === "`") {
        run += 1;
      }
      const delimiter = "`".repeat(run);
      const close = source.indexOf(delimiter, index + run);
      if (close === -1) {
        // CommonMark leaves unmatched backticks as literal text.
        masked += source.slice(index, index + run);
        index += run;
      } else {
        const end = close + run;
        masked += pushBlock(blocks, source.slice(index, end));
        index = end;
      }
      continue;
    }

    masked += source[index];
    index += 1;
  }

  return { masked, blocks };
}

function pushBlock(blocks: string[], block: string): string {
  blocks.push(block);
  return `${PLACEHOLDER}${blocks.length - 1}${PLACEHOLDER}`;
}

function findFenceEnd(source: string, start: number, marker: string): number {
  const character = marker[0];
  const closing = new RegExp(
    "^ {0,3}" + character + "{" + String(marker.length) + ",}[ \\t]*$",
  );
  let lineStart = source.indexOf("\n", start) + 1;
  if (lineStart === 0) {
    return source.length;
  }
  while (lineStart < source.length) {
    const newline = source.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? source.length : newline;
    if (closing.test(source.slice(lineStart, lineEnd))) {
      return newline === -1 ? source.length : newline + 1;
    }
    if (newline === -1) {
      return source.length;
    }
    lineStart = newline + 1;
  }
  return source.length;
}
