import { describe, expect, it } from "vitest";
import { createSettingsSaveRegistry, type PaneSaveHandle } from "./settingsSave";

function handle(dirty: boolean, save: () => Promise<boolean>): { current: PaneSaveHandle } {
  return { current: { dirty: () => dirty, save } };
}

describe("settings save registry", () => {
  it("saves only dirty panes in registration order", async () => {
    const registry = createSettingsSaveRegistry();
    const calls: string[] = [];
    registry.register(
      "models",
      handle(true, async () => {
        calls.push("models");
        return true;
      }),
    );
    registry.register(
      "advanced",
      handle(false, async () => {
        calls.push("advanced");
        return true;
      }),
    );

    await expect(registry.saveDirty()).resolves.toBe(true);
    expect(calls).toEqual(["models"]);
  });

  it("stops at the first failed pane and keeps earlier saves", async () => {
    const registry = createSettingsSaveRegistry();
    const calls: string[] = [];
    registry.register(
      "models",
      handle(true, async () => {
        calls.push("models");
        return false;
      }),
    );
    registry.register(
      "advanced",
      handle(true, async () => {
        calls.push("advanced");
        return true;
      }),
    );

    await expect(registry.saveDirty()).resolves.toBe(false);
    expect(calls).toEqual(["models"]);
  });

  it("reports dirty state and removes unregistered handles", () => {
    const registry = createSettingsSaveRegistry();
    const unregister = registry.register(
      "models",
      handle(true, async () => true),
    );
    expect(registry.hasDirty()).toBe(true);
    unregister();
    expect(registry.hasDirty()).toBe(false);
  });
});
