import type { ReactNode } from "react";
import { Icon, type IconName } from "../icons";

interface PaneFrameProps {
  title: string;
  icon: IconName;
  onClose?: () => void;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}

/** Shared chrome for the optional workspace panes. */
export function PaneFrame({
  title,
  icon,
  onClose,
  actions,
  children,
  className = "",
  bodyClassName = "",
}: PaneFrameProps) {
  return (
    <section className={`pane${className ? ` ${className}` : ""}`} aria-label={title}>
      <header className="pane-head">
        <Icon name={icon} size={14} />
        <h2>{title}</h2>
        <div className="pane-actions">
          {actions}
          {onClose ? (
            <button
              type="button"
              className="icon-button plain pane-close"
              onClick={onClose}
              aria-label={`Close ${title} pane`}
              title={`Close ${title}`}
            >
              <Icon name="close" size={13} />
            </button>
          ) : null}
        </div>
      </header>
      <div className={`pane-body${bodyClassName ? ` ${bodyClassName}` : ""}`}>{children}</div>
    </section>
  );
}
