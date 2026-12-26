import { useEffect, useRef, useState } from "react";
import { CopyButton } from "./CopyButton";
import { SettingsGroup, SettingsRow, StatusRow, Switch } from "./settings/primitives";
import { useEditorStatus } from "../lib/editor";
import { loadEditorPrefs, saveEditorPrefs, type EditorPrefs } from "../lib/editorPrefs";
import { openMicrophoneSettings, speakText, voiceStatus, type VoiceStatus } from "../lib/ipc";
import type {
  AuthStatus,
  BinaryStatus,
  Catalog,
  EffectiveConfig,
  ExtensionInfo,
  SubagentsStatus,
} from "../lib/ipc";
import type { ModelScope } from "../lib/modelOverrides";
import { modelOptionsFor } from "../lib/modelOptions";
import { selectionMatchesRunning } from "../lib/modelSwitch";
import type { PaneSaveHandle, PaneSaveRef } from "../lib/settingsSave";
import { loadVoiceLanguage, saveVoiceLanguage as persistVoiceLanguage } from "../lib/voice";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const VOICE_LANGUAGES = [
  { value: "", label: "Auto-detect" },
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "it", label: "Italian" },
  { value: "pt", label: "Portuguese" },
  { value: "hi", label: "Hindi" },
  { value: "ja", label: "Japanese" },
  { value: "ko", label: "Korean" },
  { value: "zh", label: "Chinese" },
];

const INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/amardeepio/codie/main/install.sh | sh";

/** Binary discovery, version, and install guidance. */
export function BinarySection({
  binary,
  onOpenConfig,
  onRefresh,
}: {
  binary: BinaryStatus | null;
  onRefresh: () => void;
  onOpenConfig: () => void;
}) {
  if (!binary) {
    return (
      <SettingsGroup title="Codie binary">
        <SettingsRow
          label="Status"
          control={<StatusRow>Checking…</StatusRow>}
        />
      </SettingsGroup>
    );
  }

  if (!binary.found) {
    return (
      <>
        <SettingsGroup
          title="Codie binary"
          action={
            <button type="button" className="s-button small" onClick={onRefresh}>
              Recheck
            </button>
          }
        >
          <SettingsRow
            label="Not installed"
            help="Codie is not installed or could not be found. Install it, then recheck."
            control={<StatusRow tone="error">Missing</StatusRow>}
          />
          <SettingsRow
            label="Install command"
            stacked
            control={<pre className="s-command">{INSTALL_COMMAND}</pre>}
          />
          <div className="settings-row is-actions">
            <CopyButton text={INSTALL_COMMAND} label="Copy command" />
          </div>
        </SettingsGroup>
        <p className="s-note">
          Prefer a local build? Run <code className="s-code">cargo build</code> at the repository
          root, or set <code className="s-code">CODIE_DESKTOP_BIN</code> to a binary.
        </p>
      </>
    );
  }

  return (
    <SettingsGroup
      title="Codie binary"
      action={
        <button type="button" className="s-button small" onClick={onRefresh}>
          Recheck
        </button>
      }
    >
      <SettingsRow
        label="Status"
        help={binary.version ? `Version ${binary.version}` : "Version unknown"}
        control={<StatusRow tone="ok">Found</StatusRow>}
      />
      <SettingsRow
        label="Path"
        control={
          <div className="s-path">
            <code title={binary.path ?? ""}>{binary.path ?? "—"}</code>
            <CopyButton text={binary.path ?? ""} />
          </div>
        }
      />
      <SettingsRow
        label="Source"
        control={<span className="s-value">{binary.source ?? "unknown"}</span>}
      />
      <div className="settings-row is-actions">
        <button
          type="button"
          className="s-button"
          disabled={!binary.configExists}
          onClick={onOpenConfig}
        >
          Open config.toml
        </button>
      </div>
    </SettingsGroup>
  );
}

interface ModelFormValue {
  provider: string;
  model: string;
  thinking: string;
  maxTurns: string;
  scope: ModelScope;
}

function modelFormValue(
  config: EffectiveConfig | null,
  modelScope: ModelScope,
): ModelFormValue {
  return {
    provider: config?.provider ?? "",
    model: config?.model ?? "",
    thinking: config?.thinking ?? "medium",
    maxTurns: String(config?.max_turns ?? 200),
    scope: modelScope,
  };
}

/** Provider selection, credentials, model, thinking, and turn limit. */
export function ProviderModelForm({
  config,
  catalog,
  auth,
  busy,
  modelScope,
  onSaveKey,
  onLogout,
  onApply,
  onSaveModel,
  registerSave,
  onDirtyChange,
}: {
  config: EffectiveConfig | null;
  catalog: Catalog | null;
  auth: AuthStatus | null;
  busy: boolean;
  /** Where this tab's provider and model are currently recorded. */
  modelScope: ModelScope;
  onSaveKey: (provider: string, key: string, verify: boolean) => void;
  onLogout: (provider: string) => void;
  onApply: (key: string, value: string) => void | Promise<boolean>;
  /** Applies a provider/model selection at the chosen scope. */
  onSaveModel: (selection: {
    provider: string;
    model: string;
    scope: ModelScope;
  }) => void | Promise<boolean>;
  registerSave?: (handle: PaneSaveRef) => () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const initial = modelFormValue(config, modelScope);
  const [provider, setProvider] = useState(initial.provider);
  const [model, setModel] = useState(initial.model);
  const [thinking, setThinking] = useState(initial.thinking);
  const [maxTurns, setMaxTurns] = useState(initial.maxTurns);
  const [scope, setScope] = useState<ModelScope>(initial.scope);
  const [saved, setSaved] = useState<ModelFormValue>(initial);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const saveHandle = useRef<PaneSaveHandle>({
    dirty: () => false,
    save: async () => false,
  });
  const [key, setKey] = useState("");
  const [verify, setVerify] = useState(false);

  useEffect(() => {
    if (!config || savingRef.current) {
      return;
    }
    const next = modelFormValue(config, modelScope);
    setProvider(next.provider);
    setModel(next.model);
    setThinking(next.thinking);
    setMaxTurns(next.maxTurns);
    setScope(next.scope);
    setSaved(next);
  }, [config, modelScope]);

  useEffect(() => {
    if (savingRef.current) {
      return;
    }
    setScope(modelScope);
    setSaved((current) => ({ ...current, scope: modelScope }));
  }, [modelScope]);

  const providerSpec = catalog?.providers.find((entry) => entry.id === provider);
  const authInfo = auth?.providers.find((entry) => entry.provider === provider);
  const modelOptions = modelOptionsFor(catalog?.models ?? [], provider, model);
  const selectedModel = catalog?.models.find(
    (entry) => entry.provider === provider && entry.id === model,
  );
  const running = catalog?.current ?? null;
  const selectionRunning = selectionMatchesRunning({ provider, model }, running);
  const needsKey = providerSpec?.requires_key ?? true;
  const dirty =
    Boolean(config) &&
    (provider !== saved.provider ||
      model !== saved.model ||
      scope !== saved.scope ||
      thinking !== saved.thinking ||
      maxTurns !== saved.maxTurns);

  const chooseProvider = (next: string) => {
    setProvider(next);
    setKey("");
    const spec = catalog?.providers.find((entry) => entry.id === next);
    const candidates = (catalog?.models ?? []).filter((entry) => entry.provider === next);
    const nextModel =
      config?.provider === next && config.model
        ? config.model
        : (spec?.default_model ?? candidates[0]?.id ?? "");
    setModel(nextModel);
  };

  const save = async (): Promise<boolean> => {
    if (!config || savingRef.current) {
      return false;
    }
    const target: ModelFormValue = {
      provider,
      model: model.trim(),
      thinking,
      maxTurns: String(Number(maxTurns)),
      scope,
    };
    savingRef.current = true;
    setSaving(true);
    try {
      let ok = true;
      // One call decides between a live switch, a per-tab restart, and the
      // config.toml path, so the scope choice and the selection stay together.
      if (
        target.provider !== saved.provider ||
        target.model !== saved.model ||
        target.scope !== saved.scope
      ) {
        const result = await onSaveModel({
          provider: target.provider,
          model: target.model,
          scope: target.scope,
        });
        if (result === false) {
          ok = false;
        }
      }
      if (ok && target.thinking !== saved.thinking) {
        const result = await onApply("thinking", target.thinking);
        if (result === false) {
          ok = false;
        }
      }
      if (ok && target.maxTurns !== saved.maxTurns) {
        const result = await onApply("max-turns", target.maxTurns);
        if (result === false) {
          ok = false;
        }
      }
      if (ok) {
        setProvider(target.provider);
        setModel(target.model);
        setThinking(target.thinking);
        setMaxTurns(target.maxTurns);
        setScope(target.scope);
        setSaved(target);
      }
      return ok;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  saveHandle.current = { dirty: () => dirty || savingRef.current, save };

  useEffect(() => {
    if (!registerSave) {
      return;
    }
    return registerSave(saveHandle);
  }, [registerSave]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  if (!config) {
    return (
      <SettingsGroup title="Provider and model">
        <SettingsRow
          label="Not connected"
          help="Connect to edit the provider, model, and credentials."
          control={<StatusRow tone="warn">Offline</StatusRow>}
        />
      </SettingsGroup>
    );
  }

  return (
    <>
      <SettingsGroup title="Provider" caption="Where model requests are sent.">
        {catalog ? (
          <SettingsRow
            label="Provider"
            control={
              <select
                className="s-select"
                value={provider}
                onChange={(event) => chooseProvider(event.target.value)}
              >
                {catalog.providers.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </select>
            }
          />
        ) : (
          <SettingsRow
            label="Provider"
            control={<StatusRow tone="warn">Catalog unavailable</StatusRow>}
          />
        )}

        {authInfo ? (
          <SettingsRow
            label="Credential"
            help={needsKey ? "Stored in auth.json with mode 0600." : "This provider does not require a key."}
            control={
              <StatusRow tone={authInfo.usable ? "ok" : "warn"}>
                {authInfo.usable
                  ? `Key available ${sourceLabel(authInfo)}`
                  : (authInfo.error ??
                    (needsKey
                      ? "No key configured"
                      : "Keyless provider"))}
              </StatusRow>
            }
          />
        ) : null}

        {needsKey ? (
          <>
            <SettingsRow
              label="API key"
              stacked
              help={`${providerSpec?.name ?? provider} key. It is sent only over the local sidecar pipe and never stored in the webview.`}
              control={
                <div className="s-key-row">
                  <input
                    className="s-input"
                    type="password"
                    value={key}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={authInfo?.configured ? "Replace the stored key…" : "Paste an API key"}
                    aria-label={`${providerSpec?.name ?? provider} API key`}
                    onChange={(event) => setKey(event.target.value)}
                  />
                  <button
                    type="button"
                    className="s-button primary"
                    disabled={busy || !key.trim() || !provider}
                    onClick={() => {
                      const value = key.trim();
                      setKey("");
                      onSaveKey(provider, value, verify);
                    }}
                  >
                    Save key
                  </button>
                  {authInfo?.source === "stored" ? (
                    <button
                      type="button"
                      className="s-button"
                      disabled={busy}
                      onClick={() => onLogout(provider)}
                    >
                      Log out
                    </button>
                  ) : null}
                </div>
              }
            />
            <SettingsRow
              label="Verification"
              help="Check the key with the provider before storing it."
              control={
                <Switch
                  label="Verify with the provider"
                  checked={verify}
                  onChange={setVerify}
                />
              }
            />
          </>
        ) : null}
      </SettingsGroup>

      <SettingsGroup title="Model" caption="Applied to this session when you save.">
        <SettingsRow
          label="Running"
          help="Reported by the active codie session, not just saved to config.toml."
          control={
            <StatusRow tone={running ? (selectionRunning ? "ok" : "warn") : "warn"}>
              {running ? `${running.provider}/${running.model}` : "Unknown"}
            </StatusRow>
          }
        />
        {catalog ? (
          <SettingsRow
            label="Model"
            help={
              selectedModel
                ? `${formatTokens(selectedModel.context_window)} context · ${
                    selectedModel.reasoning ? "reasoning" : "standard"
                  }`
                : undefined
            }
            control={
              <select
                className="s-select"
                value={model}
                onChange={(event) => setModel(event.target.value)}
              >
                {modelOptions.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </select>
            }
          />
        ) : null}
        <SettingsRow
          label="Thinking"
          control={
            <select
              className="s-select"
              value={thinking}
              onChange={(event) => setThinking(event.target.value)}
            >
              {THINKING_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          }
        />
        <SettingsRow
          label="Max turns"
          control={
            <input
              className="s-input is-narrow"
              type="number"
              min={1}
              value={maxTurns}
              aria-label="Maximum turns"
              onChange={(event) => setMaxTurns(event.target.value)}
            />
          }
        />
        <SettingsRow
          label="Apply to"
          help={
            scope === "workspace"
              ? "Kept with this workspace and passed to this tab's codie process. Other tabs and the CLI keep their own selection."
              : "Written to config.toml, so every tab and the CLI use it."
          }
          control={
            <select
              className="s-select"
              value={scope}
              aria-label="Where to record the provider and model"
              onChange={(event) => setScope(event.target.value as ModelScope)}
            >
              <option value="default">Default for every tab</option>
              <option value="workspace">This workspace only</option>
            </select>
          }
        />
        <div className="settings-row is-actions">
          <span className="s-foot-note">
            {running
              ? selectionRunning
                ? `Running ${running.provider}/${running.model}.`
                : `Selection differs from running ${running.provider}/${running.model}. Save changes to switch.`
              : "A model change applies immediately."}
          </span>
          <button
            type="button"
            className="s-button primary"
            disabled={busy || saving || !dirty}
            onClick={() => void save()}
          >
            {saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      </SettingsGroup>

      <p className="s-note">
        Environment overrides (<code className="s-code">CODIE_PROVIDER</code>,{" "}
        <code className="s-code">CODIE_MODEL</code>, <code className="s-code">CODIE_THINKING</code>)
        take precedence over config.toml. A provider change restarts this tab; a model change applies
        in place.
      </p>
    </>
  );
}

function sourceLabel(auth: { source: string | null; env_var: string | null }): string {
  switch (auth.source) {
    case "stored":
      return "in auth.json";
    case "environment":
      return auth.env_var ? `from ${auth.env_var}` : "from the environment";
    case "keyless":
      return "(keyless provider)";
    default:
      return auth.source ? `via ${auth.source}` : "in the credential store";
  }
}

interface AdvancedValue {
  allow: string[];
  baseUrl: string;
  disabled: string[];
}

function advancedValue(config: EffectiveConfig | null): AdvancedValue {
  return {
    allow: config?.allow ?? [],
    baseUrl: (config?.base_url ?? "").trim(),
    disabled: config?.extensions_disabled ?? [],
  };
}

/** Allow list, base URL, and disabled extensions. */
export function AdvancedSection({
  config,
  busy,
  onApply,
  registerSave,
  onDirtyChange,
}: {
  config: EffectiveConfig | null;
  busy: boolean;
  onApply: (key: string, value: string) => void | Promise<boolean>;
  registerSave?: (handle: PaneSaveRef) => () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const initial = advancedValue(config);
  const [allow, setAllow] = useState(initial.allow.join(", "));
  const [baseUrl, setBaseUrl] = useState(initial.baseUrl);
  const [disabled, setDisabled] = useState(initial.disabled.join(", "));
  const [saved, setSaved] = useState<AdvancedValue>(initial);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const saveHandle = useRef<PaneSaveHandle>({
    dirty: () => false,
    save: async () => false,
  });

  useEffect(() => {
    if (!config || savingRef.current) {
      return;
    }
    const next = advancedValue(config);
    setAllow(next.allow.join(", "));
    setBaseUrl(next.baseUrl);
    setDisabled(next.disabled.join(", "));
    setSaved(next);
  }, [config]);

  const nextAllow = splitList(allow);
  const nextDisabled = splitList(disabled);
  const allowDirty = nextAllow.join(",") !== saved.allow.join(",");
  const disabledDirty = nextDisabled.join(",") !== saved.disabled.join(",");
  const baseUrlDirty = baseUrl.trim() !== saved.baseUrl;
  const dirty = Boolean(config) && (allowDirty || baseUrlDirty || disabledDirty);

  const save = async (): Promise<boolean> => {
    if (!config || savingRef.current) {
      return false;
    }
    const target: AdvancedValue = {
      allow: nextAllow,
      baseUrl: baseUrl.trim(),
      disabled: nextDisabled,
    };
    savingRef.current = true;
    setSaving(true);
    try {
      let ok = true;
      if (allowDirty) {
        const result = await onApply("allow", target.allow.join(","));
        if (result === false) {
          ok = false;
        }
      }
      if (ok && baseUrlDirty) {
        const result = await onApply("base-url", target.baseUrl);
        if (result === false) {
          ok = false;
        }
      }
      if (ok && disabledDirty) {
        const result = await onApply("extensions-disabled", target.disabled.join(","));
        if (result === false) {
          ok = false;
        }
      }
      if (ok) {
        setAllow(target.allow.join(", "));
        setBaseUrl(target.baseUrl);
        setDisabled(target.disabled.join(", "));
        setSaved(target);
      }
      return ok;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  saveHandle.current = { dirty: () => dirty || savingRef.current, save };

  useEffect(() => {
    if (!registerSave) {
      return;
    }
    return registerSave(saveHandle);
  }, [registerSave]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  if (!config) {
    return (
      <SettingsGroup title="Configuration">
        <SettingsRow label="Not connected" control={<StatusRow tone="warn">Offline</StatusRow>} />
      </SettingsGroup>
    );
  }

  return (
    <>
      <SettingsGroup title="Configuration">
        <SettingsRow
          label="Pre-approved tools"
          stacked
          help="Comma-separated tool names. Replaces the configured allow list; use the approval cards for one-off decisions."
          control={
            <input
              className="s-input"
              value={allow}
              spellCheck={false}
              placeholder="e.g. read, grep"
              aria-label="Pre-approved tools"
              onChange={(event) => setAllow(event.target.value)}
            />
          }
        />
        <SettingsRow
          label="Base URL"
          stacked
          help="Leave empty to use the provider default."
          control={
            <input
              className="s-input"
              value={baseUrl}
              spellCheck={false}
              placeholder="provider default"
              aria-label="Base URL"
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          }
        />
        <SettingsRow
          label="Disabled extensions"
          stacked
          help="Comma-separated extension names that should not load."
          control={
            <input
              className="s-input"
              value={disabled}
              spellCheck={false}
              placeholder="comma-separated names"
              aria-label="Disabled extensions"
              onChange={(event) => setDisabled(event.target.value)}
            />
          }
        />
        <div className="settings-row is-actions">
          <button
            type="button"
            className="s-button primary"
            disabled={busy || saving || !dirty}
            onClick={() => void save()}
          >
            {saving ? "Saving…" : "Save advanced settings"}
          </button>
        </div>
      </SettingsGroup>
      <p className="s-note">These values are written to config.toml and apply to new runs.</p>
    </>
  );
}

/** Read-only extension inventory. */
export function ExtensionsSection({
  extensions,
  disabled,
  onRefresh,
}: {
  extensions: ExtensionInfo[];
  disabled: string[];
  onRefresh: () => void;
}) {
  return (
    <SettingsGroup
      title="Installed extensions"
      caption="Manifests under ~/.config/codie/extensions or .codie/extensions."
      action={
        <button type="button" className="s-button small" onClick={onRefresh}>
          Refresh
        </button>
      }
    >
      {extensions.length === 0 ? (
        <div className="settings-empty">
          No extension manifests found. Add one to either folder and refresh.
        </div>
      ) : (
        extensions.map((extension) => (
          <SettingsRow
            key={`${extension.source}:${extension.path}`}
            label={extension.name}
            help={
              <>
                {extension.description ?? "No description"}
                <code className="s-path-inline" title={extension.path}>
                  {extension.path}
                </code>
              </>
            }
            control={
              <div className="s-badges">
                <span className="s-badge">{extension.version}</span>
                <span className="s-badge">{extension.source}</span>
                {disabled.includes(extension.name) ? (
                  <span className="s-badge is-error">disabled</span>
                ) : null}
              </div>
            }
          />
        ))
      )}
    </SettingsGroup>
  );
}

/** Built-in editor and optional VS Code integration. */
export function EditorSection() {
  const status = useEditorStatus();
  const [prefs, setPrefs] = useState<EditorPrefs>(() => loadEditorPrefs());
  const update = (patch: Partial<EditorPrefs>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    saveEditorPrefs(next);
  };
  return (
    <>
      <SettingsGroup title="External editor">
        <SettingsRow
          label="Visual Studio Code"
          help={
            status === null
              ? "Checking for VS Code…"
              : status.vscode
                ? "Use VS Code in the Files pane or a tool card to open the current file there."
                : "Not found. Install it and run “Shell Command: Install 'code' command in PATH”."
          }
          control={
            <StatusRow tone={status?.vscode ? "ok" : "neutral"}>
              {status === null ? "Checking…" : status.vscode ? "Detected" : "Not found"}
            </StatusRow>
          }
        />
        {status?.vscodePath ? (
          <SettingsRow
            label="Path"
            control={
              <div className="s-path">
                <code title={status.vscodePath}>{status.vscodePath}</code>
                <CopyButton text={status.vscodePath} />
              </div>
            }
          />
        ) : null}
      </SettingsGroup>

      <SettingsGroup title="On save">
        <SettingsRow
          label="Trim trailing whitespace"
          control={
            <Switch
              label="Trim trailing whitespace on save"
              checked={prefs.trimOnSave}
              onChange={(checked) => update({ trimOnSave: checked })}
            />
          }
        />
        <SettingsRow
          label="Ensure final newline"
          control={
            <Switch
              label="Ensure a final newline on save"
              checked={prefs.finalNewlineOnSave}
              onChange={(checked) => update({ finalNewlineOnSave: checked })}
            />
          }
        />
      </SettingsGroup>

      <p className="s-note">
        Set <code className="s-code">CODIE_VSCODE_BIN</code> to a <code className="s-code">code</code>{" "}
        executable to override detection. Word wrap lives in the editor: use <strong>Wrap</strong> or{" "}
        <kbd>⌥Z</kbd>.
      </p>
    </>
  );
}

/** Config, auth, and session locations. */
export function PathsSection({
  config,
  binary,
  onOpenConfig,
}: {
  config: EffectiveConfig | null;
  binary: BinaryStatus | null;
  onOpenConfig: () => void;
}) {
  const configPath = config?.config_path ?? binary?.configPath ?? "";
  const authPath = config?.auth_path ?? binary?.authPath ?? "";
  return (
    <SettingsGroup title="Locations" caption="Where Codie keeps configuration and sessions.">
      <SettingsRow
        label="config.toml"
        control={
          <div className="s-path">
            <code title={configPath}>{configPath || "—"}</code>
            <CopyButton text={configPath} />
            <button
              type="button"
              className="link-button"
              disabled={!configPath}
              onClick={onOpenConfig}
            >
              Open
            </button>
          </div>
        }
      />
      <SettingsRow
        label="auth.json"
        control={
          <div className="s-path">
            <code title={authPath}>{authPath || "—"}</code>
            <CopyButton text={authPath} />
          </div>
        }
      />
      <SettingsRow
        label="sessions"
        control={
          <div className="s-path">
            <code title={config?.session_dir ?? ""}>{config?.session_dir ?? "—"}</code>
            <CopyButton text={config?.session_dir ?? ""} />
          </div>
        }
      />
    </SettingsGroup>
  );
}

/** Desktop delegation preference and the agent types loaded for this workspace. */
export function SubagentsSection({
  subagents,
  enabled,
  parallel,
  onToggle,
  onParallel,
}: {
  subagents: SubagentsStatus | null;
  enabled: boolean;
  parallel: number;
  onToggle: (enabled: boolean) => void;
  onParallel: (limit: number) => void;
}) {
  return (
    <>
      <SettingsGroup title="Delegation" caption="A delegated task runs in its own agent session.">
        <SettingsRow
          label="Enable subagent delegation"
          help="The desktop declares the task tool and lets the model decide when to use it."
          control={
            <Switch
              label="Enable subagent delegation in the desktop app"
              checked={enabled}
              onChange={onToggle}
            />
          }
        />
        <SettingsRow
          label="Max parallel"
          control={
            <select
              className="s-select"
              value={parallel}
              disabled={!enabled}
              aria-label="Maximum parallel subagents"
              onChange={(event) => onParallel(Number(event.target.value))}
            >
              {[1, 2, 3, 4, 5, 6, 7, 8].map((limit) => (
                <option key={limit} value={limit}>
                  {limit}
                </option>
              ))}
            </select>
          }
        />
        <SettingsRow
          label="Session state"
          control={
            <StatusRow tone={subagents?.active ? "ok" : enabled ? "warn" : "neutral"}>
              {subagents?.active
                ? `${subagents.mode} · ${subagents.runs.filter((run) => run.state === "running").length} running`
                : enabled
                  ? "Inactive until restart"
                  : "Disabled"}
            </StatusRow>
          }
        />
      </SettingsGroup>

      {subagents?.types.length ? (
        <SettingsGroup title="Agent types" caption="From built-in agents and .codie/agents/*.md.">
          {subagents.types.map((type) => (
            <SettingsRow
              key={type.name}
              label={type.name}
              help={type.description ?? "No description"}
              control={
                <div className="s-badges">
                  <span className="s-badge">{type.model ?? "inherits model"}</span>
                  <span className="s-badge">
                    {type.tools === "inherit" ? "inherits tools" : type.tools.join(", ")}
                  </span>
                </div>
              }
            />
          ))}
        </SettingsGroup>
      ) : null}

      <p className="s-note">
        Per-type tools and budgets stay in <code className="s-code">config.toml</code>. Changes here
        apply to new sessions.
      </p>
    </>
  );
}

/** Dictation and read-aloud preferences. */
export function VoiceSection() {
  const [language, setLanguage] = useState(() => loadVoiceLanguage());
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void voiceStatus()
      .then((next) => {
        if (!cancelled) {
          setStatus(next);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const chooseLanguage = (value: string) => {
    setLanguage(value);
    persistVoiceLanguage(value);
  };

  const testVoice = () => {
    setError(null);
    void speakText("This is how Codie reads messages aloud.").catch((reason) => {
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  };

  return (
    <>
      <SettingsGroup title="Dictation" caption="The composer microphone turns speech into a prompt.">
        <SettingsRow
          label="Model"
          help="Microsoft MAI-Transcribe 2.5 through OpenRouter."
          control={<span className="s-value">MAI-Transcribe 2.5</span>}
        />
        <SettingsRow
          label="Language"
          help="Auto-detect works for mixed or unknown languages."
          control={
            <select
              className="s-select"
              value={language}
              aria-label="Dictation language"
              onChange={(event) => chooseLanguage(event.target.value)}
            >
              {VOICE_LANGUAGES.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </select>
          }
        />
        <SettingsRow
          label="Recording limit"
          help="Recording stops automatically at the limit."
          control={<span className="s-value">60 seconds</span>}
        />
        <SettingsRow
          label="OpenRouter key"
          help="Configure it in Models & Provider."
          control={
            <StatusRow tone={status ? (status.configured ? "ok" : "warn") : "neutral"}>
              {status ? (status.configured ? "Configured" : "Missing") : "Checking…"}
            </StatusRow>
          }
        />
        <SettingsRow
          label="Microphone"
          help="macOS asks for access the first time you dictate."
          control={
            <button
              type="button"
              className="s-button"
              onClick={() => void openMicrophoneSettings().catch(() => undefined)}
            >
              Open System Settings
            </button>
          }
        />
      </SettingsGroup>

      <SettingsGroup title="Read aloud" caption="Messages are read locally with macOS speech.">
        <SettingsRow
          label="System voice"
          help="Uses the voice selected in System Settings → Accessibility → Spoken Content."
          control={
            <button type="button" className="s-button" onClick={testVoice}>
              Test voice
            </button>
          }
        />
      </SettingsGroup>

      {error ? (
        <p className="settings-error" role="alert">
          {error}
        </p>
      ) : null}

      <p className="s-note">
        Recordings are resampled to 16 kHz mono and uploaded to Azure through OpenRouter; nothing is
        written to disk.
      </p>
    </>
  );
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}m tokens`;
  }
  if (value >= 1000) {
    return `${Math.round(value / 1000)}k tokens`;
  }
  return `${value} tokens`;
}
