import type { ReactNode } from "react";

/** A titled, inset group of settings rows, matching macOS System Settings. */
export function SettingsGroup({
  title,
  caption,
  action,
  children,
}: {
  title?: string;
  caption?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="settings-group">
      {title || action ? (
        <header className="settings-group-head">
          <div className="settings-group-copy">
            {title ? <h3 className="settings-group-title">{title}</h3> : null}
            {caption ? <p className="settings-group-caption">{caption}</p> : null}
          </div>
          {action ? <div className="settings-group-action">{action}</div> : null}
        </header>
      ) : null}
      <div className="settings-card">{children}</div>
    </section>
  );
}

/** One label/help pair with its control on the trailing edge. */
export function SettingsRow({
  label,
  help,
  control,
  stacked = false,
}: {
  label: string;
  help?: ReactNode;
  control: ReactNode;
  /** Put the control below the label instead of beside it. */
  stacked?: boolean;
}) {
  return (
    <div className={`settings-row${stacked ? " is-stacked" : ""}`}>
      <div className="settings-row-copy">
        <span className="settings-row-label">{label}</span>
        {help ? <span className="settings-row-help">{help}</span> : null}
      </div>
      <div className="settings-row-control">{control}</div>
    </div>
  );
}

/** macOS-style switch. The row label describes the setting. */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <label className="s-switch">
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="s-switch-track" aria-hidden="true" />
    </label>
  );
}

/** Colored dot plus words, so status is not conveyed by color alone. */
export function StatusRow({
  tone = "neutral",
  children,
}: {
  tone?: "ok" | "warn" | "error" | "neutral";
  children: ReactNode;
}) {
  return (
    <span className={`s-status is-${tone}`}>
      <span className="s-status-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

/** Full-width pane scaffold: fixed heading, scrolling body, optional footer. */
export function SettingsPane({
  title,
  description,
  footer,
  children,
}: {
  title: string;
  description?: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="settings-pane">
      <div className="settings-pane-scroll">
        <header className="settings-pane-head">
          <h2>{title}</h2>
          {description ? <p>{description}</p> : null}
        </header>
        <div className="settings-pane-body">{children}</div>
      </div>
      {footer ? <footer className="settings-pane-foot">{footer}</footer> : null}
    </div>
  );
}
