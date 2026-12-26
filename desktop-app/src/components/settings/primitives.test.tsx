import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SettingsGroup, SettingsRow, StatusRow, Switch } from "./primitives";

describe("settings primitives", () => {
  it("renders a labeled, role=switch control", () => {
    const html = renderToStaticMarkup(
      <Switch checked label="Enable subagent delegation" onChange={() => undefined} />,
    );
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-label="Enable subagent delegation"');
    expect(html).toContain("checked");
    expect(html).toContain("s-switch-track");
  });

  it("groups a row with its label and help text", () => {
    const html = renderToStaticMarkup(
      <SettingsGroup title="Model" caption="Applied when you save">
        <SettingsRow
          label="Thinking"
          help="Reasoning effort"
          control={<StatusRow tone="ok">Ready</StatusRow>}
        />
      </SettingsGroup>,
    );
    expect(html).toContain("settings-card");
    expect(html).toContain("Thinking");
    expect(html).toContain("Reasoning effort");
    expect(html).toContain("is-ok");
  });

  it("stacks the control below a long field", () => {
    const html = renderToStaticMarkup(
      <SettingsRow label="API key" stacked control={<input aria-label="API key" />} />,
    );
    expect(html).toContain("is-stacked");
  });
});
