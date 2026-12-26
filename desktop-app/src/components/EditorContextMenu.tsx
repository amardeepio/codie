import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./icons";

export interface EditorContextMenuItem {
  id: string;
  label: string;
  icon?: IconName;
  shortcut?: string;
  disabled?: boolean;
  separatorBefore?: boolean;
  run: () => Promise<void> | void;
}

export interface EditorContextMenuState {
  x: number;
  y: number;
  items: EditorContextMenuItem[];
}

/** Custom right-click menu shared by CodeMirror editors. */
export function EditorContextMenu({
  menu,
  onClose,
}: {
  menu: EditorContextMenuState | null;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [menu]);

  useEffect(() => {
    if (!menu) {
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) {
        return;
      }
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    const close = () => onClose();
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu, onClose]);

  if (!menu) {
    return null;
  }

  const width = 224;
  const estimatedHeight =
    16 +
    menu.items.reduce(
      (total, item) => total + (item.separatorBefore ? 9 : 29),
      0,
    ) +
    (error ? 30 : 0);
  const viewportWidth = window.innerWidth || width + 16;
  const viewportHeight = window.innerHeight || estimatedHeight + 16;
  const x = Math.min(menu.x, Math.max(8, viewportWidth - width - 8));
  const y = Math.min(menu.y, Math.max(8, viewportHeight - estimatedHeight - 8));

  const run = async (item: EditorContextMenuItem) => {
    if (item.disabled) {
      return;
    }
    setError(null);
    try {
      await item.run();
      onClose();
    } catch (actionError) {
      setError(
        actionError instanceof Error ? actionError.message : String(actionError),
      );
    }
  };

  return createPortal(
    <div
      ref={menuRef}
      className="session-menu editor-context-menu"
      role="menu"
      style={{ left: x, top: y }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {menu.items.map((item) => (
        <div key={item.id} role="none">
          {item.separatorBefore ? <div className="session-menu-sep" /> : null}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void run(item)}
          >
            {item.icon ? <Icon name={item.icon} size={13} /> : null}
            <span>{item.label}</span>
            {item.shortcut ? (
              <span className="editor-context-menu-shortcut">{item.shortcut}</span>
            ) : null}
          </button>
        </div>
      ))}
      {error ? (
        <p className="editor-context-menu-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>,
    document.body,
  );
}
