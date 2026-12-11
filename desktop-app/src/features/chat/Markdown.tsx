import {
  Children,
  isValidElement,
  memo,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { copyText } from "../../lib/clipboard";
import { normalizeMathDelimiters } from "../../lib/math";
import { WorkspaceImage } from "../../components/WorkspaceImage";

interface MarkdownProps {
  content: string;
  dark: boolean;
  streaming: boolean;
  workspace: string;
  onOpenUrl?: (url: string) => void;
  onReveal?: (path: string) => void;
}

const MAX_CACHE_ENTRIES = 200;
const highlightCache = new Map<string, string>();

function cached(key: string): string | undefined {
  const value = highlightCache.get(key);
  if (value !== undefined) {
    // Refresh insertion order for the LRU cap.
    highlightCache.delete(key);
    highlightCache.set(key, value);
  }
  return value;
}

function cache(key: string, value: string) {
  highlightCache.set(key, value);
  if (highlightCache.size > MAX_CACHE_ENTRIES) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) {
      highlightCache.delete(oldest);
    }
  }
}

export const Markdown = memo(function Markdown({
  content,
  dark,
  streaming,
  workspace,
  onOpenUrl,
  onReveal,
}: MarkdownProps) {
  const components: Components = {
    img({ src, alt, title }) {
      if (!src) {
        return null;
      }
      return (
        <WorkspaceImage
          workspace={workspace}
          src={src}
          alt={alt ?? undefined}
          title={typeof title === "string" ? title : null}
          onReveal={onReveal}
          onOpenUrl={onOpenUrl}
        />
      );
    },
    pre({ children }) {
      const child = Children.toArray(children)[0];
      if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
        const match = /language-([\w+#-]+)/.exec(child.props.className ?? "");
        return (
          <CodeBlock
            code={nodeText(child.props.children).replace(/\n$/, "")}
            language={match?.[1] ?? null}
            dark={dark}
            streaming={streaming}
          />
        );
      }
      return <pre>{children}</pre>;
    },
    code({ children, className }) {
      return <code className={`inline-code${className ? ` ${className}` : ""}`}>{children}</code>;
    },
    a({ href, children }) {
      return (
        <a
          href={href}
          onClick={(event) => {
            // The webview must never navigate away from the app; only
            // allowlisted external schemes reach the opener.
            event.preventDefault();
            if (href && onOpenUrl && /^(https?:|mailto:)/i.test(href)) {
              onOpenUrl(href);
            }
          }}
        >
          {children}
        </a>
      );
    },
  };

  const markdown = useMemo(() => normalizeMathDelimiters(content), [content]);

  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[[rehypeKatex, { errorColor: "var(--text-muted)" }]]}
        components={components}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
});

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(nodeText).join("");
  }
  return "";
}

interface CodeBlockProps {
  code: string;
  language: string | null;
  dark: boolean;
  streaming: boolean;
}

function CodeBlock({ code, language, dark, streaming }: CodeBlockProps) {
  const key = `${dark ? "dark" : "light"}:${language ?? "text"}:${code}`;
  const [html, setHtml] = useState<string | null>(() => cached(key) ?? null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (streaming || !language) {
      setHtml(null);
      return;
    }
    const hit = cached(key);
    if (hit) {
      setHtml(hit);
      return;
    }
    setHtml(null);
    // The highlighter (Shiki, its grammars, and the WASM engine) lives in its
    // own chunk and only loads when a code block is complete.
    void import("../../lib/highlight")
      .then(({ highlightCode }) => highlightCode(code, language, dark))
      .then((result) => {
        if (!cancelled && result) {
          cache(key, result);
          setHtml(result);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [code, dark, key, language, streaming]);

  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-lang">{language ?? "text"}</span>
        <button
          type="button"
          className="code-copy"
          onClick={() => {
            void copyText(code).then(() => setCopied(true));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {html ? (
        // Shiki escapes the code before wrapping it in spans; the markup is
        // generated locally and never includes user HTML.
        <div className="code-body" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="code-plain">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}
