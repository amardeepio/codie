import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { BinarySection, ProviderModelForm } from "./SettingsSections";
import type {
  AuthStatus,
  BinaryStatus,
  Catalog,
  EffectiveConfig,
  SettingsNotice,
} from "../lib/ipc";
import type { ModelScope } from "../lib/modelOverrides";

interface OnboardingDialogProps {
  open: boolean;
  binary: BinaryStatus | null;
  config: EffectiveConfig | null;
  catalog: Catalog | null;
  auth: AuthStatus | null;
  connected: boolean;
  connecting: boolean;
  busy: boolean;
  workspace: string;
  notice: SettingsNotice | null;
  restartRequired: boolean;
  onWorkspaceChange: (value: string) => void;
  onConnect: () => void;
  onSaveKey: (provider: string, key: string, verify: boolean) => void;
  onLogout: (provider: string) => void;
  onApply: (key: string, value: string) => void | Promise<boolean>;
  modelScope: ModelScope;
  onSaveModel: (selection: {
    provider: string;
    model: string;
    scope: ModelScope;
  }) => void | Promise<boolean>;
  onRefresh: () => void;
  onOpenConfig: () => void;
  onFinish: () => void;
  onSkip: () => void;
}

/** First-run setup: binary, workspace, provider, key, and model. */
export function OnboardingDialog({
  open,
  binary,
  config,
  catalog,
  auth,
  connected,
  connecting,
  busy,
  workspace,
  notice,
  restartRequired,
  onWorkspaceChange,
  onConnect,
  onSaveKey,
  onLogout,
  onApply,
  modelScope,
  onSaveModel,
  onRefresh,
  onOpenConfig,
  onFinish,
  onSkip,
}: OnboardingDialogProps) {
  if (!open) {
    return null;
  }

  const chooseWorkspace = async () => {
    const selection = await openDialog({
      directory: true,
      multiple: false,
      title: "Choose a workspace",
    });
    if (typeof selection === "string") {
      onWorkspaceChange(selection);
    }
  };

  const usableProvider = auth?.providers.some((provider) => provider.usable) ?? false;

  return (
    <div className="palette-backdrop" role="presentation">
      <div className="settings onboarding" role="dialog" aria-modal="true" aria-label="Welcome to Codie">
        <header className="settings-head">
          <div>
            <h2>Welcome to Codie</h2>
            <p className="muted small">
              A native desktop client for the codie agent. Set up the binary, workspace, and model.
            </p>
          </div>
        </header>

        {notice ? (
          <p
            className={notice.tone === "error" ? "settings-error" : "settings-ok"}
            role={notice.tone === "error" ? "alert" : "status"}
          >
            {notice.text}
          </p>
        ) : null}

        <BinarySection binary={binary} onRefresh={onRefresh} onOpenConfig={onOpenConfig} />

        {binary?.found ? (
          <>
            <section className="settings-section">
              <h3>Workspace</h3>
              <div className="onboarding-workspace">
                <input
                  value={workspace}
                  spellCheck={false}
                  disabled={connected || connecting}
                  aria-label="Workspace"
                  onChange={(event) => onWorkspaceChange(event.target.value)}
                />
                <button
                  type="button"
                  className="button ghost"
                  disabled={connected || connecting}
                  onClick={() => void chooseWorkspace()}
                >
                  Browse…
                </button>
                {connected ? (
                  <span className="pill">connected</span>
                ) : (
                  <button
                    type="button"
                    className="button primary"
                    disabled={connecting || !workspace.trim()}
                    onClick={onConnect}
                  >
                    {connecting ? "Starting…" : "Connect"}
                  </button>
                )}
              </div>
              {connected ? (
                <p className="muted small">Codie will start in this directory.</p>
              ) : (
                <p className="muted small">
                  Codie reads and edits files in this directory. Pick the repository you want to work
                  in.
                </p>
              )}
            </section>

            {connected ? (
              config && catalog ? (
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
              ) : (
                <p className="muted small">Loading providers and models…</p>
              )
            ) : (
              <p className="muted small">Connect to detect providers, models, and credentials.</p>
            )}
          </>
        ) : (
          <p className="muted small">
            Install codie first, then recheck. You can also set{" "}
            <code className="inline-code">CODIE_DESKTOP_BIN</code> to a built binary.
          </p>
        )}

        {restartRequired ? (
          <p className="settings-ok">
            A restart will apply the provider or credential changes when you finish.
          </p>
        ) : null}

        <footer className="settings-foot">
          <button type="button" className="link-button" onClick={onSkip}>
            Skip for now
          </button>
          <div className="settings-actions">
            {connected && auth && !usableProvider ? (
              <span className="muted small">Add an API key to finish, or skip and configure later.</span>
            ) : null}
            <button
              type="button"
              className="button primary"
              disabled={!binary?.found || !connected || !usableProvider}
              onClick={onFinish}
            >
              Finish setup
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
