import { useEffect } from "react";
import {
  AdvancedSection,
  BinarySection,
  EditorSection,
  ExtensionsSection,
  PathsSection,
  ProviderModelForm,
  SubagentsSection,
} from "./SettingsSections";
import type {
  AuthStatus,
  BinaryStatus,
  Catalog,
  EffectiveConfig,
  ExtensionInfo,
  SettingsNotice,
  SubagentsStatus,
} from "../lib/ipc";
import type { ThemePalette } from "../lib/theme";
import type { ModelScope } from "../lib/modelOverrides";

interface SettingsDialogProps {
  open: boolean;
  config: EffectiveConfig | null;
  catalog: Catalog | null;
  auth: AuthStatus | null;
  binary: BinaryStatus | null;
  extensions: ExtensionInfo[];
  themes: ThemePalette[];
  themeName: string;
  busy: boolean;
  restartRequired: boolean;
  notice: SettingsNotice | null;
  subagents: SubagentsStatus | null;
  subagentsEnabled: boolean;
  subagentParallel: number;
  onThemeChange: (name: string) => void;
  onApply: (key: string, value: string) => void;
  modelScope: ModelScope;
  onSaveModel: (selection: { provider: string; model: string; scope: ModelScope }) => void;
  onSaveKey: (provider: string, key: string, verify: boolean) => void;
  onLogout: (provider: string) => void;
  onRefresh: () => void;
  onOpenConfig: () => void;
  onRestart: () => void;
  onSubagentsToggle: (enabled: boolean) => void;
  onSubagentParallel: (limit: number) => void;
  onClose: () => void;
}

export function SettingsDialog({
  open,
  config,
  catalog,
  auth,
  binary,
  extensions,
  themes,
  themeName,
  busy,
  restartRequired,
  notice,
  subagents,
  subagentsEnabled,
  subagentParallel,
  onThemeChange,
  onApply,
  modelScope,
  onSaveModel,
  onSaveKey,
  onLogout,
  onRefresh,
  onOpenConfig,
  onRestart,
  onSubagentsToggle,
  onSubagentParallel,
  onClose,
}: SettingsDialogProps) {
  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="palette-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="settings" role="dialog" aria-modal="true" aria-label="Settings">
        <header className="settings-head">
          <h2>Settings</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close settings">
            ×
          </button>
        </header>

        {restartRequired ? (
          <div className="settings-restart" role="status">
            <span>
              Restart the session to apply provider, base URL, extension, or subagent changes.
            </span>
            <button type="button" className="button ghost" disabled={busy} onClick={onRestart}>
              Restart session
            </button>
          </div>
        ) : null}

        {notice ? (
          <p
            className={notice.tone === "error" ? "settings-error" : "settings-ok"}
            role={notice.tone === "error" ? "alert" : "status"}
          >
            {notice.text}
          </p>
        ) : null}

        <BinarySection binary={binary} onRefresh={onRefresh} onOpenConfig={onOpenConfig} />

        <ProviderModelForm
          config={config}
          catalog={catalog}
          auth={auth}
          busy={busy}
          modelScope={modelScope}
          onSaveKey={onSaveKey}
          onLogout={onLogout}
          onApply={onApply}
          onSaveModel={onSaveModel}
        />

        <AdvancedSection config={config} busy={busy} onApply={onApply} />

        <SubagentsSection
          subagents={subagents}
          enabled={subagentsEnabled}
          parallel={subagentParallel}
          onToggle={onSubagentsToggle}
          onParallel={onSubagentParallel}
        />

        <ExtensionsSection
          extensions={extensions}
          disabled={config?.extensions_disabled ?? []}
          onRefresh={onRefresh}
        />

        <EditorSection />

        <section className="settings-section">
          <h3>Appearance</h3>
          <label className="field">
            <span>Theme</span>
            <select value={themeName} onChange={(event) => onThemeChange(event.target.value)}>
              <option value="system">System</option>
              {themes.map((theme) => (
                <option key={theme.name} value={theme.name}>
                  {theme.name}
                </option>
              ))}
            </select>
          </label>
          {themes.length === 0 ? (
            <p className="muted small">Connect to load codie's palettes.</p>
          ) : null}
        </section>

        <PathsSection config={config} binary={binary} onOpenConfig={onOpenConfig} />

        <footer className="settings-foot">
          <span className="muted small">
            Changes write to config.toml. Model changes apply immediately; provider changes apply
            after a restart.
          </span>
          <button type="button" className="button ghost" onClick={onClose}>
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
