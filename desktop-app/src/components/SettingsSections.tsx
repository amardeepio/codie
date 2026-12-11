import { useEffect, useState } from "react";
import { CopyButton } from "./CopyButton";
import { useEditorStatus } from "../lib/editor";
import {
  loadEditorPrefs,
  saveEditorPrefs,
  type EditorPrefs,
} from "../lib/editorPrefs";
import type {
  AuthStatus,
  BinaryStatus,
  Catalog,
  EffectiveConfig,
  ExtensionInfo,
  SubagentsStatus,
} from "../lib/ipc";
import type { ModelScope } from "../lib/modelOverrides";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/amardeepio/codie/main/install.sh | sh";

/** Binary discovery, version, and install guidance. */
export function BinarySection({
  binary,
  onRefresh,
  onOpenConfig,
}: {
  binary: BinaryStatus | null;
  onRefresh: () => void;
  onOpenConfig: () => void;
}) {
  if (!binary) {
    return (
      <section className="settings-section">
        <h3>Codie binary</h3>
        <p className="muted small">Checking…</p>
      </section>
    );
  }

  if (!binary.found) {
    return (
      <section className="settings-section">
        <h3>Codie binary</h3>
        <p className="settings-error">
          Codie is not installed or could not be found. Install it, then recheck.
        </p>
        <pre className="settings-command">{INSTALL_COMMAND}</pre>
        <div className="settings-actions">
          <CopyButton text={INSTALL_COMMAND} label="Copy command" />
          <button type="button" className="button ghost" onClick={onRefresh}>
            Recheck
          </button>
        </div>
        <p className="muted small">
          Prefer a local build? Run <code className="inline-code">cargo build</code> at the repository
          root, or set <code className="inline-code">CODIE_DESKTOP_BIN</code> to a binary.
        </p>
      </section>
    );
  }

  return (
    <section className="settings-section">
      <h3>Codie binary</h3>
      <dl className="facts">
        <dt>Path</dt>
        <dd className="mono wrap">{binary.path}</dd>
        <dt>Source</dt>
        <dd>{binary.source ?? "unknown"}</dd>
        <dt>Version</dt>
        <dd className="mono">{binary.version ?? "unknown"}</dd>
      </dl>
      <div className="settings-actions">
        <button type="button" className="button ghost" onClick={onRefresh}>
          Recheck
        </button>
        <button
          type="button"
          className="button ghost"
          disabled={!binary.configExists}
          onClick={onOpenConfig}
        >
          Open config.toml
        </button>
      </div>
    </section>
  );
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
}: {
  config: EffectiveConfig | null;
  catalog: Catalog | null;
  auth: AuthStatus | null;
  busy: boolean;
  /** Where this tab's provider and model are currently recorded. */
  modelScope: ModelScope;
  onSaveKey: (provider: string, key: string, verify: boolean) => void;
  onLogout: (provider: string) => void;
  onApply: (key: string, value: string) => void;
  /** Applies a provider/model selection at the chosen scope. */
  onSaveModel: (selection: { provider: string; model: string; scope: ModelScope }) => void;
}) {
  const [provider, setProvider] = useState(config?.provider ?? "");
  const [model, setModel] = useState(config?.model ?? "");
  const [thinking, setThinking] = useState(config?.thinking ?? "medium");
  const [maxTurns, setMaxTurns] = useState(String(config?.max_turns ?? 200));
  const [scope, setScope] = useState<ModelScope>(modelScope);
  const [key, setKey] = useState("");
  const [verify, setVerify] = useState(false);

  useEffect(() => {
    if (!config) {
      return;
    }
    setProvider(config.provider);
    setModel(config.model);
    setThinking(config.thinking);
    setMaxTurns(String(config.max_turns));
  }, [config]);

  useEffect(() => {
    setScope(modelScope);
  }, [modelScope]);

  const providerSpec = catalog?.providers.find((entry) => entry.id === provider);
  const authInfo = auth?.providers.find((entry) => entry.provider === provider);
  const models = (catalog?.models ?? []).filter((entry) => entry.provider === provider);
  const selectedModel = catalog?.models.find(
    (entry) => entry.provider === provider && entry.id === model,
  );
  const needsKey = providerSpec?.requires_key ?? true;
  const dirty =
    Boolean(config) &&
    (provider !== config?.provider ||
      model !== config?.model ||
      scope !== modelScope ||
      thinking !== config?.thinking ||
      Number(maxTurns) !== config?.max_turns);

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

  const save = () => {
    if (!config) {
      return;
    }
    // One call decides between a live switch, a per-tab restart, and the
    // config.toml path, so the scope choice and the selection stay together.
    if (provider !== config.provider || model !== config.model || scope !== modelScope) {
      onSaveModel({ provider, model, scope });
    }
    if (thinking !== config.thinking) {
      onApply("thinking", thinking);
    }
    if (Number(maxTurns) !== config.max_turns) {
      onApply("max-turns", String(Number(maxTurns)));
    }
  };

  if (!config) {
    return (
      <section className="settings-section">
        <h3>Provider and model</h3>
        <p className="muted small">Connect to edit the provider, model, and credentials.</p>
      </section>
    );
  }

  return (
    <>
      <section className="settings-section">
        <h3>Provider and credentials</h3>
        {catalog ? (
          <label className="field field-column">
            <span>Provider</span>
            <select value={provider} onChange={(event) => chooseProvider(event.target.value)}>
              {catalog.providers.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p className="muted small">Connect to load the provider catalog.</p>
        )}

        {authInfo ? (
          <p className={`settings-status ${authInfo.usable ? "is-ok" : "is-warn"}`}>
            {authInfo.usable
              ? `Key available ${sourceLabel(authInfo)}.`
              : authInfo.error ??
                (needsKey
                  ? `No key configured. Save one below or set ${authInfo.env_var ?? "the provider env var"}.`
                  : "This provider does not require a key.")}
          </p>
        ) : null}

        {needsKey ? (
          <div className="settings-key">
            <input
              type="password"
              value={key}
              autoComplete="off"
              spellCheck={false}
              placeholder={authInfo?.configured ? "Replace the stored key…" : "Paste an API key"}
              aria-label={`${providerSpec?.name ?? provider} API key`}
              onChange={(event) => setKey(event.target.value)}
            />
            <div className="settings-key-actions">
              <button
                type="button"
                className="button primary"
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
                  className="button ghost"
                  disabled={busy}
                  onClick={() => onLogout(provider)}
                >
                  Log out
                </button>
              ) : null}
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={verify}
                  onChange={(event) => setVerify(event.target.checked)}
                />
                <span>Verify with the provider</span>
              </label>
            </div>
            <p className="muted small">
              The key is sent only over the local sidecar pipe and stored in auth.json (mode 0600).
              It is never written to webview storage or logs.
            </p>
          </div>
        ) : null}
      </section>

      <section className="settings-section">
        <h3>Model</h3>
        {catalog ? (
          <>
            <label className="field field-column">
              <span>Model</span>
              <select value={model} onChange={(event) => setModel(event.target.value)}>
                {!models.some((entry) => entry.id === model) && model ? (
                  <option value={model}>{model}</option>
                ) : null}
                {models.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </select>
            </label>
            {selectedModel ? (
              <p className="settings-meta">
                {formatTokens(selectedModel.context_window)} context ·{" "}
                {selectedModel.reasoning ? "reasoning" : "standard"}
              </p>
            ) : null}
          </>
        ) : null}
        <div className="settings-grid-2">
          <label className="field field-column">
            <span>Thinking</span>
            <select value={thinking} onChange={(event) => setThinking(event.target.value)}>
              {THINKING_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
          <label className="field field-column">
            <span>Max turns</span>
            <input
              type="number"
              min={1}
              value={maxTurns}
              onChange={(event) => setMaxTurns(event.target.value)}
            />
          </label>
        </div>
        <label className="field field-column">
          <span>Apply to</span>
          <select
            value={scope}
            onChange={(event) => setScope(event.target.value as ModelScope)}
            aria-label="Where to record the provider and model"
          >
            <option value="default">Default for every tab (config.toml)</option>
            <option value="workspace">This workspace only</option>
          </select>
        </label>
        <p className="muted small">
          {scope === "workspace"
            ? "Kept with this workspace and passed to this tab's codie process. Other tabs and the CLI keep their own selection."
            : "Written to config.toml, so every tab and the CLI use it."}
        </p>
        <div className="settings-actions settings-actions-end">
          <span className="muted small">
            {catalog?.current
              ? `Running: ${catalog.current.provider}/${catalog.current.model}. A model change applies immediately; a provider change restarts this tab.`
              : "A model change applies immediately; a provider change restarts this tab."}
          </span>
          <button type="button" className="button primary" disabled={busy || !dirty} onClick={save}>
            Save provider &amp; model
          </button>
        </div>
        <p className="muted small">
          Environment overrides (<code className="inline-code">CODIE_PROVIDER</code>,{" "}
          <code className="inline-code">CODIE_MODEL</code>,{" "}
          <code className="inline-code">CODIE_THINKING</code>) take precedence over config.toml.
        </p>
      </section>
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

/** Allow list, base URL, and disabled extensions. */
export function AdvancedSection({
  config,
  busy,
  onApply,
}: {
  config: EffectiveConfig | null;
  busy: boolean;
  onApply: (key: string, value: string) => void;
}) {
  const [allow, setAllow] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [disabled, setDisabled] = useState("");

  useEffect(() => {
    if (!config) {
      return;
    }
    setAllow(config.allow.join(", "));
    setBaseUrl(config.base_url ?? "");
    setDisabled(config.extensions_disabled.join(", "));
  }, [config]);

  if (!config) {
    return (
      <section className="settings-section">
        <h3>Advanced</h3>
        <p className="muted small">Connect to edit the configuration.</p>
      </section>
    );
  }

  const nextAllow = splitList(allow);
  const nextDisabled = splitList(disabled);
  const allowDirty = nextAllow.join(",") !== config.allow.join(",");
  const disabledDirty = nextDisabled.join(",") !== config.extensions_disabled.join(",");
  const baseUrlDirty = baseUrl.trim() !== (config.base_url ?? "");

  return (
    <section className="settings-section">
      <h3>Advanced</h3>
      <label className="field field-column">
        <span>Pre-approved tools</span>
        <input
          value={allow}
          spellCheck={false}
          placeholder="e.g. read, grep"
          onChange={(event) => setAllow(event.target.value)}
        />
      </label>
      <p className="muted small">
        Replaces the configured allow list. Use the approval cards for one-off decisions.
      </p>
      <label className="field field-column">
        <span>Base URL</span>
        <input
          value={baseUrl}
          spellCheck={false}
          placeholder="provider default"
          onChange={(event) => setBaseUrl(event.target.value)}
        />
      </label>
      <label className="field field-column">
        <span>Disabled extensions</span>
        <input
          value={disabled}
          spellCheck={false}
          placeholder="comma-separated names"
          onChange={(event) => setDisabled(event.target.value)}
        />
      </label>
      <div className="settings-actions">
        <button
          type="button"
          className="button primary"
          disabled={busy || !(allowDirty || baseUrlDirty || disabledDirty)}
          onClick={() => {
            if (allowDirty) {
              onApply("allow", nextAllow.join(","));
            }
            if (baseUrlDirty) {
              onApply("base-url", baseUrl.trim());
            }
            if (disabledDirty) {
              onApply("extensions-disabled", nextDisabled.join(","));
            }
          }}
        >
          Save advanced settings
        </button>
      </div>
    </section>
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
    <section className="settings-section">
      <div className="settings-section-head">
        <h3>Extensions</h3>
        <button type="button" className="link-button" onClick={onRefresh}>
          Refresh
        </button>
      </div>
      {extensions.length === 0 ? (
        <p className="muted small">
          No manifests found under ~/.config/codie/extensions or .codie/extensions.
        </p>
      ) : (
        <ul className="extension-list">
          {extensions.map((extension) => (
            <li key={`${extension.source}:${extension.path}`}>
              <div className="extension-head">
                <strong>{extension.name}</strong>
                <span className="mono small">{extension.version}</span>
                <span className="pill subtle">{extension.source}</span>
                {disabled.includes(extension.name) ? (
                  <span className="badge badge-error">disabled</span>
                ) : null}
              </div>
              {extension.description ? (
                <p className="muted small">{extension.description}</p>
              ) : null}
              <p className="extension-path mono">{extension.path}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Paths and the "open config file" action. */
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
    <section className="settings-section">
      <h3>Editor</h3>
      <p className="muted small">
        Files open in Codie's built-in editor. VS Code is an optional shortcut for files you
        want in your own editor.
      </p>
      {status === null ? (
        <p className="muted small">Checking for VS Code…</p>
      ) : status.vscode ? (
        <p className="muted small">
          Visual Studio Code detected at <code>{status.vscodePath}</code>. Use{" "}
          <strong>VS Code</strong> in the Files pane or a tool card to open the current file
          there.
        </p>
      ) : (
        <p className="muted small">
          Visual Studio Code was not found. Install it, then run “Shell Command: Install
          'code' command in PATH” from its command palette. The built-in editor is always
          available.
        </p>
      )}
      <p className="muted small">
        Set <code>CODIE_VSCODE_BIN</code> to a <code>code</code> executable to override
        detection.
      </p>
      <label className="settings-toggle">
        <input
          type="checkbox"
          checked={prefs.trimOnSave}
          onChange={(event) => update({ trimOnSave: event.target.checked })}
        />
        <span>Trim trailing whitespace on save</span>
      </label>
      <label className="settings-toggle">
        <input
          type="checkbox"
          checked={prefs.finalNewlineOnSave}
          onChange={(event) => update({ finalNewlineOnSave: event.target.checked })}
        />
        <span>Ensure a final newline on save</span>
      </label>
      <p className="muted small">
        Word wrap applies to all open editor tabs: use the <strong>Wrap</strong> button or{" "}
        <kbd>⌥Z</kbd> in the editor.
      </p>
    </section>
  );
}

export function PathsSection({
  config,
  binary,
  onOpenConfig,
}: {
  config: EffectiveConfig | null;
  binary: BinaryStatus | null;
  onOpenConfig: () => void;
}) {
  return (
    <section className="settings-section">
      <h3>Paths</h3>
      <div className="field-row">
        <span className="field-label">config.toml</span>
        <code className="field-value">{config?.config_path ?? binary?.configPath ?? "—"}</code>
        {config?.config_path || binary?.configPath ? (
          <div className="settings-actions">
            <CopyButton text={config?.config_path ?? binary?.configPath ?? ""} />
            <button type="button" className="link-button" onClick={onOpenConfig}>
              Open
            </button>
          </div>
        ) : null}
      </div>
      <div className="field-row">
        <span className="field-label">auth.json</span>
        <code className="field-value">{config?.auth_path ?? binary?.authPath ?? "—"}</code>
        <CopyButton text={config?.auth_path ?? binary?.authPath ?? ""} />
      </div>
      <div className="field-row">
        <span className="field-label">sessions</span>
        <code className="field-value">{config?.session_dir ?? "—"}</code>
        <CopyButton text={config?.session_dir ?? ""} />
      </div>
    </section>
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
    <section className="settings-section">
      <h3>Subagent delegation</h3>
      <p className="muted small">
        A delegated task runs in its own agent session with its own turn budget. The desktop
        declares the <code className="inline-code">task</code> tool by default and lets the model
        decide when to use it.
      </p>
      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => onToggle(event.target.checked)}
        />
        <span>Enable subagent delegation in the desktop app</span>
      </label>
      <div className="settings-grid-2">
        <label className="field field-column">
          <span>Max parallel</span>
          <select
            value={parallel}
            disabled={!enabled}
            onChange={(event) => onParallel(Number(event.target.value))}
          >
            {[1, 2, 3, 4, 5, 6, 7, 8].map((limit) => (
              <option key={limit} value={limit}>
                {limit}
              </option>
            ))}
          </select>
        </label>
        <div className="field field-column">
          <span>Session state</span>
          <strong className="settings-meta">
            {subagents?.active
              ? `${subagents.mode} · ${subagents.runs.filter((run) => run.state === "running").length} running`
              : enabled
                ? "inactive until restart"
                : "disabled"}
          </strong>
        </div>
      </div>
      <p className="muted small">
        Types come from built-in agents and <code className="inline-code">.codie/agents/*.md</code>.
        Budgets and per-type tools stay in <code className="inline-code">config.toml</code>.
      </p>
      {subagents?.types.length ? (
        <dl className="facts">
          {subagents.types.map((type) => (
            <div key={type.name} className="settings-type-row">
              <dt>{type.name}</dt>
              <dd>
                {type.description ?? "No description"}
                <span className="settings-meta">
                  {type.model ?? "inherits model"} ·{" "}
                  {type.tools === "inherit" ? "inherits tools" : type.tools.join(", ")}
                </span>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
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
