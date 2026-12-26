import { useCallback, useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "./icons";
import { SettingsGroup, SettingsPane, SettingsRow } from "./settings/primitives";
import {
  AdvancedSection,
  BinarySection,
  EditorSection,
  ExtensionsSection,
  PathsSection,
  ProviderModelForm,
  SubagentsSection,
  VoiceSection,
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
import {
  createSettingsSaveRegistry,
  type PaneSaveRef,
} from "../lib/settingsSave";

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
  onApply: (key: string, value: string) => void | Promise<boolean>;
  modelScope: ModelScope;
  /** Opens a specific pane when the request nonce changes. */
  paneRequest?: SettingsPaneRequest | null;
  onSaveModel: (selection: {
    provider: string;
    model: string;
    scope: ModelScope;
  }) => void | Promise<boolean>;
  onSaveKey: (provider: string, key: string, verify: boolean) => void;
  onLogout: (provider: string) => void;
  onRefresh: () => void;
  onOpenConfig: () => void;
  onRestart: () => void;
  onSubagentsToggle: (enabled: boolean) => void;
  onSubagentParallel: (limit: number) => void;
  onClose: () => void;
}

export type SettingsPaneId =
  | "general"
  | "models"
  | "voice"
  | "subagents"
  | "extensions"
  | "editor"
  | "advanced";

export interface SettingsPaneRequest {
  pane: SettingsPaneId;
  nonce: number;
}

type PaneId = SettingsPaneId;

const PANES: Array<{ id: PaneId; label: string; icon: IconName }> = [
  { id: "general", label: "General", icon: "gear" },
  { id: "models", label: "Models & Provider", icon: "spark" },
  { id: "voice", label: "Voice", icon: "mic" },
  { id: "subagents", label: "Subagents", icon: "branch" },
  { id: "extensions", label: "Extensions", icon: "layout" },
  { id: "editor", label: "Editor", icon: "edit" },
  { id: "advanced", label: "Advanced", icon: "sliders" },
];

const PANE_KEY = "codie.settings.pane";

function storedPane(): PaneId {
  try {
    const saved = localStorage.getItem(PANE_KEY);
    if (saved && PANES.some((pane) => pane.id === saved)) {
      return saved as PaneId;
    }
  } catch {
    // Storage can be unavailable; fall through to the default.
  }
  return "general";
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
  paneRequest,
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
  const [pane, setPane] = useState<PaneId>(storedPane);
  const handledPaneRequest = useRef<number | null>(null);
  const [saveRegistry] = useState(createSettingsSaveRegistry);
  const [dirtyPanes, setDirtyPanes] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const registerPane = useCallback(
    (id: string, handle: PaneSaveRef) => {
      const unregister = saveRegistry.register(id, handle);
      return () => {
        unregister();
        setDirtyPanes((current) => {
          if (!current.has(id)) {
            return current;
          }
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      };
    },
    [saveRegistry],
  );

  const markPaneDirty = useCallback((id: string, dirty: boolean) => {
    setDirtyPanes((current) => {
      const has = current.has(id);
      if (has === dirty) {
        return current;
      }
      const next = new Set(current);
      if (dirty) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, []);

  const registerModels = useCallback(
    (handle: PaneSaveRef) => registerPane("models", handle),
    [registerPane],
  );
  const markModelsDirty = useCallback(
    (dirty: boolean) => markPaneDirty("models", dirty),
    [markPaneDirty],
  );
  const registerAdvanced = useCallback(
    (handle: PaneSaveRef) => registerPane("advanced", handle),
    [registerPane],
  );
  const markAdvancedDirty = useCallback(
    (dirty: boolean) => markPaneDirty("advanced", dirty),
    [markPaneDirty],
  );

  const anyDirty = dirtyPanes.size > 0;

  const requestClose = useCallback(() => {
    if (saving) {
      return;
    }
    if (saveRegistry.hasDirty() || dirtyPanes.size > 0) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [dirtyPanes, onClose, saveRegistry, saving]);

  const handleDone = useCallback(async () => {
    if (saving) {
      return;
    }
    if (!saveRegistry.hasDirty() && dirtyPanes.size === 0) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      const ok = await saveRegistry.saveDirty();
      if (ok) {
        setConfirmDiscard(false);
        onClose();
      }
    } finally {
      setSaving(false);
    }
  }, [dirtyPanes, onClose, saveRegistry, saving]);

  useEffect(() => {
    try {
      localStorage.setItem(PANE_KEY, pane);
    } catch {
      // Persisting the pane is a convenience, not a requirement.
    }
  }, [pane]);

  useEffect(() => {
    if (!open || !paneRequest || handledPaneRequest.current === paneRequest.nonce) {
      return;
    }
    handledPaneRequest.current = paneRequest.nonce;
    setPane(paneRequest.pane);
  }, [open, paneRequest]);

  useEffect(() => {
    if (!open) {
      setConfirmDiscard(false);
      setSaving(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      if (saving) {
        return;
      }
      if (confirmDiscard) {
        setConfirmDiscard(false);
        return;
      }
      requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, saving, confirmDiscard, requestClose]);

  if (!open) {
    return null;
  }

  const slot = (id: PaneId, panel: React.ReactNode) => (
    <div
      key={id}
      className="settings-pane-slot"
      id={`settings-pane-${id}`}
      role="tabpanel"
      aria-labelledby={`settings-tab-${id}`}
      hidden={pane !== id}
    >
      {panel}
    </div>
  );

  return (
    <div className="palette-backdrop settings-backdrop" role="presentation">
      <div className="settings" role="dialog" aria-modal="true" aria-label="Settings">
        <header className="settings-titlebar">
          <div className="settings-traffic" role="presentation">
            <button
              type="button"
              className="traffic-light is-close"
              aria-label="Close settings"
              title="Close settings (Esc)"
              onClick={requestClose}
            >
              <Icon name="close" size={7} strokeWidth={2.6} />
            </button>
            <span className="traffic-light is-min" aria-hidden="true" />
            <span className="traffic-light is-max" aria-hidden="true" />
          </div>
          <h1>Settings</h1>
          <span aria-hidden="true" />
        </header>

        <div className="settings-body">
          <nav
            className="settings-sidebar"
            role="tablist"
            aria-label="Settings categories"
            aria-orientation="vertical"
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
                return;
              }
              event.preventDefault();
              const index = PANES.findIndex((entry) => entry.id === pane);
              const step = event.key === "ArrowDown" ? 1 : PANES.length - 1;
              const next = PANES[(index + step) % PANES.length];
              setPane(next.id);
              document.getElementById(`settings-tab-${next.id}`)?.focus();
            }}
          >
            {PANES.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                id={`settings-tab-${entry.id}`}
                aria-selected={pane === entry.id}
                aria-controls={`settings-pane-${entry.id}`}
                className={`settings-nav-item${pane === entry.id ? " is-active" : ""}`}
                onClick={() => setPane(entry.id)}
              >
                <Icon name={entry.icon} size={14} />
                {entry.label}
              </button>
            ))}
          </nav>

          <div className="settings-content">
            {restartRequired || notice ? (
              <div className="settings-banners">
                {restartRequired ? (
                  <div className="settings-restart" role="status">
                    <span>
                      Restart the session to apply provider, base URL, extension, or subagent
                      changes.
                    </span>
                    <button
                      type="button"
                      className="s-button small"
                      disabled={busy}
                      onClick={onRestart}
                    >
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
              </div>
            ) : null}

            {slot(
              "general",
              <SettingsPane
                title="General"
                description="Appearance, the Codie installation, and where files live."
              >
                <SettingsGroup title="Appearance">
                  <SettingsRow
                    label="Theme"
                    help="System follows the macOS appearance."
                    control={
                      <select
                        className="s-select"
                        value={themeName}
                        aria-label="Theme"
                        onChange={(event) => onThemeChange(event.target.value)}
                      >
                        <option value="system">System</option>
                        {themes.map((theme) => (
                          <option key={theme.name} value={theme.name}>
                            {theme.name}
                          </option>
                        ))}
                      </select>
                    }
                  />
                </SettingsGroup>
                <BinarySection
                  binary={binary}
                  onRefresh={onRefresh}
                  onOpenConfig={onOpenConfig}
                />
                <PathsSection config={config} binary={binary} onOpenConfig={onOpenConfig} />
              </SettingsPane>,
            )}

            {slot(
              "models",
              <SettingsPane
                title="Models & Provider"
                description="Choose the provider, credentials, and the model that runs this session."
              >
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
                  registerSave={registerModels}
                  onDirtyChange={markModelsDirty}
                />
              </SettingsPane>,
            )}

            {slot(
              "voice",
              <SettingsPane
                title="Voice"
                description="Dictate prompts with the microphone and let Codie read replies aloud."
              >
                <VoiceSection />
              </SettingsPane>,
            )}

            {slot(
              "subagents",
              <SettingsPane
                title="Subagents"
                description="Let Codie delegate work to child agent sessions."
              >
                <SubagentsSection
                  subagents={subagents}
                  enabled={subagentsEnabled}
                  parallel={subagentParallel}
                  onToggle={onSubagentsToggle}
                  onParallel={onSubagentParallel}
                />
              </SettingsPane>,
            )}

            {slot(
              "extensions",
              <SettingsPane
                title="Extensions"
                description="Manifests that add tools or commands to this workspace."
              >
                <ExtensionsSection
                  extensions={extensions}
                  disabled={config?.extensions_disabled ?? []}
                  onRefresh={onRefresh}
                />
              </SettingsPane>,
            )}

            {slot(
              "editor",
              <SettingsPane
                title="Editor"
                description="The built-in editor and optional VS Code integration."
              >
                <EditorSection />
              </SettingsPane>,
            )}

            {slot(
              "advanced",
              <SettingsPane
                title="Advanced"
                description="Tool approvals and endpoint overrides written to config.toml."
              >
                <AdvancedSection
                  config={config}
                  busy={busy}
                  onApply={onApply}
                  registerSave={registerAdvanced}
                  onDirtyChange={markAdvancedDirty}
                />
              </SettingsPane>,
            )}
          </div>
        </div>

        <footer className="settings-footer">
          <span
            className="settings-foot-path"
            title={config?.config_path ?? binary?.configPath ?? ""}
          >
            {config?.config_path ?? binary?.configPath ?? "config.toml"}
            {anyDirty ? " · Unsaved changes" : ""}
          </span>
          <button
            type="button"
            className="s-button primary"
            disabled={saving}
            onClick={() => void handleDone()}
          >
            {saving ? "Saving…" : "Done"}
          </button>
        </footer>
      </div>
      {confirmDiscard ? (
        <div className="settings-confirm-backdrop" role="presentation">
          <div
            className="settings-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="settings-discard-title"
          >
            <h2 id="settings-discard-title">Discard unsaved changes?</h2>
            <p>Your edits on this pane have not been saved.</p>
            <div className="settings-confirm-actions">
              <button
                type="button"
                className="s-button"
                onClick={() => setConfirmDiscard(false)}
              >
                Keep editing
              </button>
              <button
                type="button"
                className="s-button primary"
                onClick={() => {
                  setConfirmDiscard(false);
                  onClose();
                }}
              >
                Discard
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
