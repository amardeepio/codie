import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SettingsDialog } from "./SettingsDialog";
import type { Catalog, EffectiveConfig } from "../lib/ipc";

const noop = () => undefined;

interface RenderOverrides {
  config?: EffectiveConfig | null;
  catalog?: Catalog | null;
}

function render({ config = null, catalog = null }: RenderOverrides = {}): string {
  return renderToStaticMarkup(
    <SettingsDialog
      open
      config={config}
      catalog={catalog}
      auth={null}
      binary={null}
      extensions={[]}
      themes={[]}
      themeName="system"
      busy={false}
      restartRequired={false}
      notice={null}
      subagents={null}
      subagentsEnabled={false}
      subagentParallel={4}
      onThemeChange={noop}
      onApply={noop}
      modelScope="default"
      onSaveModel={noop}
      onSaveKey={noop}
      onLogout={noop}
      onRefresh={noop}
      onOpenConfig={noop}
      onRestart={noop}
      onSubagentsToggle={noop}
      onSubagentParallel={noop}
      onClose={noop}
    />,
  );
}

describe("SettingsDialog", () => {
  it("uses sidebar tabs and one panel per category", () => {
    const html = render();
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("General");
    expect(html).toContain("Models &amp; Provider");
    expect(html).toContain("Voice");
    expect(html).toContain('role="tabpanel"');
  });

  it("keeps the sheet chrome and grouped rows", () => {
    const html = render();
    expect(html).toContain("settings-titlebar");
    expect(html).toContain("settings-footer");
    expect(html).toContain("settings-pane");
    expect(html).toContain("settings-card");
    expect(html).toContain("Done");
  });

  it("shows the running model separately from the saved selection", () => {
    const config: EffectiveConfig = {
      provider: "openrouter",
      model: "new-model",
      thinking: "medium",
      max_turns: 200,
      allow: [],
      base_url: null,
      extensions_disabled: [],
      session_dir: "/tmp/sessions",
      config_path: "/tmp/config.toml",
      auth_path: "/tmp/auth.json",
    };
    const catalog: Catalog = {
      current: { api: "openai-completions", provider: "nebius", model: "old-model" },
      context_window: 1000,
      models: [],
      providers: [
        {
          id: "openrouter",
          name: "OpenRouter",
          requires_key: true,
          env_var: "OPENROUTER_API_KEY",
          default_model: "new-model",
        },
      ],
    };

    const html = render({ config, catalog });
    expect(html).toContain("Running");
    expect(html).toContain("nebius/old-model");
    expect(html).toContain("Selection differs from running nebius/old-model");
  });
});
