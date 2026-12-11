import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons";

interface LightboxProps {
  src: string;
  alt: string;
  /** Workspace-relative path, when the image came from disk. */
  path?: string;
  onReveal?: (path: string) => void;
  onClose: () => void;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 6;

export function Lightbox({ src, alt, path, onReveal, onClose }: LightboxProps) {
  const [zoom, setZoom] = useState(1);
  const [actualSize, setActualSize] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  const clamp = useCallback((value: number) => {
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(value.toFixed(2))));
  }, []);

  useEffect(() => {
    closeRef.current?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setZoom((value) => clamp(value + 0.25));
        setActualSize(true);
      } else if (event.key === "-") {
        event.preventDefault();
        setZoom((value) => clamp(value - 0.25));
        setActualSize(true);
      } else if (event.key === "0") {
        event.preventDefault();
        setZoom(1);
        setActualSize(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [clamp, onClose]);

  const onWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      if (!event.metaKey && !event.ctrlKey) {
        return;
      }
      event.preventDefault();
      setActualSize(true);
      setZoom((value) => clamp(value - event.deltaY * 0.002));
    },
    [clamp],
  );

  return createPortal(
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt || "Image preview"}
      onMouseDown={(event) => {
        if (event.target === viewportRef.current) {
          onClose();
        }
      }}
    >
      <div className="lightbox-bar">
        <span className="lightbox-title" title={path ?? alt}>
          {alt || path || "Image"}
        </span>
        <div className="lightbox-tools">
          <button
            type="button"
            className="lightbox-button"
            aria-label="Zoom out"
            title="Zoom out ( − )"
            onClick={() => {
              setActualSize(true);
              setZoom((value) => clamp(value - 0.25));
            }}
          >
            −
          </button>
          <span className="lightbox-zoom" aria-live="polite">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            className="lightbox-button"
            aria-label="Zoom in"
            title="Zoom in ( + )"
            onClick={() => {
              setActualSize(true);
              setZoom((value) => clamp(value + 0.25));
            }}
          >
            +
          </button>
          <button
            type="button"
            className={`lightbox-button${actualSize ? " is-active" : ""}`}
            title="Reset to fit ( 0 )"
            onClick={() => {
              setActualSize(false);
              setZoom(1);
            }}
          >
            Fit
          </button>
          {path && onReveal ? (
            <button
              type="button"
              className="lightbox-button"
              title="Reveal in the file manager"
              onClick={() => onReveal(path)}
            >
              Reveal
            </button>
          ) : null}
          <a className="lightbox-button" href={src} download={path?.split("/").pop() ?? "image"}>
            Save
          </a>
          <button
            ref={closeRef}
            type="button"
            className="lightbox-button lightbox-close"
            aria-label="Close preview"
            title="Close (Esc)"
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      </div>
      <div className="lightbox-viewport" ref={viewportRef} onWheel={onWheel}>
        <img
          className={actualSize ? "is-actual" : ""}
          src={src}
          alt={alt}
          style={
            actualSize
              ? {
                  maxWidth: "none",
                  maxHeight: "none",
                  transform: `scale(${zoom})`,
                  transformOrigin: "center center",
                }
              : undefined
          }
          draggable={false}
        />
      </div>
    </div>,
    document.body,
  );
}
