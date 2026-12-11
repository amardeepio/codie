import { useCallback, useEffect, useMemo, useState } from "react";
import { readWorkspaceImage } from "../lib/ipc";
import { Icon } from "./icons";
import { Lightbox } from "./Lightbox";

interface WorkspaceImageProps {
  workspace: string;
  src: string;
  alt?: string;
  title?: string | null;
  onReveal?: (path: string) => void;
  onOpenUrl?: (url: string) => void;
}

type ImageState =
  | { status: "loading" }
  | { status: "ready"; dataUrl: string }
  | { status: "error"; message: string };

/**
 * Decoded images are kept so scrolling back does not re-read them from disk.
 *
 * Each entry is a base64 data URL that can reach tens of megabytes, so the cache
 * is bounded by both entry count and total size and evicts least-recently-used
 * entries. Without a bound a long session with many screenshots grows for the
 * lifetime of the process.
 */
const MAX_CACHE_ENTRIES = 24;
const MAX_CACHE_CHARS = 32 * 1024 * 1024;

const cache = new Map<string, string>();
let cacheChars = 0;

function cacheGet(key: string): string | undefined {
  const value = cache.get(key);
  if (value === undefined) {
    return undefined;
  }
  // Re-insert so the Map's insertion order becomes least-recently-used order.
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function cacheSet(key: string, value: string): void {
  const previous = cache.get(key);
  if (previous !== undefined) {
    cacheChars -= previous.length;
    cache.delete(key);
  }
  cache.set(key, value);
  cacheChars += value.length;

  while (cache.size > MAX_CACHE_ENTRIES || (cacheChars > MAX_CACHE_CHARS && cache.size > 1)) {
    const oldest = cache.keys().next();
    if (oldest.done) {
      break;
    }
    const evicted = cache.get(oldest.value);
    if (evicted !== undefined) {
      cacheChars -= evicted.length;
    }
    cache.delete(oldest.value);
  }
}

/** Decodes common markdown escapes without letting a bad URL throw. */
function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * Renders an image created by the agent. Relative and absolute paths are read
 * through the workspace-confined Rust command; remote images are never loaded
 * by the webview.
 */
export function WorkspaceImage({
  workspace,
  src,
  alt,
  title,
  onReveal,
  onOpenUrl,
}: WorkspaceImageProps) {
  const raw = src.trim();
  const inline = /^(data|blob):/i.test(raw);
  const remote = /^https?:/i.test(raw);
  const forbidden = /^(file|javascript|vbscript):/i.test(raw) || raw.startsWith("//");
  const path = useMemo(() => {
    if (inline || remote || forbidden) {
      return "";
    }
    return decodePath(raw).replace(/^\.\//, "");
  }, [forbidden, inline, raw, remote]);

  const [state, setState] = useState<ImageState>(() => {
    if (inline) {
      return { status: "ready", dataUrl: raw };
    }
    if (remote || forbidden) {
      return {
        status: "error",
        message: remote
          ? "Remote images are disabled; open the link instead."
          : "That image source is not allowed.",
      };
    }
    const cached = cacheGet(`${workspace}::${path}`);
    return cached ? { status: "ready", dataUrl: cached } : { status: "loading" };
  });
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (inline || remote || forbidden || !workspace || !path) {
      return;
    }
    const key = `${workspace}::${path}`;
    const cached = cacheGet(key);
    if (cached) {
      setState({ status: "ready", dataUrl: cached });
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    void readWorkspaceImage(workspace, path)
      .then((image) => {
        cacheSet(key, image.dataUrl);
        if (!cancelled) {
          setState({ status: "ready", dataUrl: image.dataUrl });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({ status: "error", message: String(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [forbidden, inline, path, remote, workspace]);

  const reveal = useCallback(() => {
    if (path && onReveal) {
      onReveal(path);
    }
  }, [onReveal, path]);

  if (remote) {
    return (
      <span className="image-link">
        <Icon name="globe" size={14} />
        <button type="button" className="link-button" onClick={() => onOpenUrl?.(raw)}>
          {alt || raw}
        </button>
      </span>
    );
  }

  if (state.status === "loading") {
    return (
      <figure className="workspace-image is-loading" aria-busy="true">
        <div className="workspace-image-skeleton">
          <Icon name="chart" size={22} />
          <span>Loading image…</span>
        </div>
        {path ? <figcaption>{path}</figcaption> : null}
      </figure>
    );
  }

  if (state.status === "error") {
    return (
      <figure className="workspace-image is-error">
        <div className="workspace-image-error">
          <span>{state.message}</span>
          {path && onReveal ? (
            <button type="button" className="link-button" onClick={reveal}>
              Reveal
            </button>
          ) : null}
        </div>
        {path ? <figcaption>{path}</figcaption> : null}
      </figure>
    );
  }

  const label = alt || (path ? fileName(path) : "Image");
  return (
    <>
      <figure className="workspace-image">
        <button
          type="button"
          className="workspace-image-button"
          onClick={() => setOpen(true)}
          title={title ?? "Open image preview"}
          aria-label={`Open ${label} in the image viewer`}
        >
          <img src={state.dataUrl} alt={label} loading="lazy" decoding="async" draggable={false} />
          <span className="workspace-image-hint" aria-hidden="true">
            Click to expand
          </span>
        </button>
        {path ? (
          <figcaption>
            <span title={path}>{path}</span>
            {onReveal ? (
              <button type="button" className="link-button" onClick={reveal}>
                Reveal
              </button>
            ) : null}
          </figcaption>
        ) : null}
      </figure>
      {open ? (
        <Lightbox
          src={state.dataUrl}
          alt={label}
          path={path || undefined}
          onReveal={onReveal}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
