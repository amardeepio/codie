import { describe, expect, it } from "vitest";
import type { CatalogModel } from "./ipc";
import { modelOptionsFor } from "./modelOptions";

function model(provider: string, id: string, name: string): CatalogModel {
  return {
    id,
    name,
    provider,
    api: "openai",
    context_window: 1000,
    max_output_tokens: 100,
    reasoning: false,
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  };
}

describe("modelOptionsFor", () => {
  const catalog = [
    model("opencode-go", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1017"),
    model("openrouter", "deepseek/deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash (OpenRouter)"),
    model("opencode-go", "deepseek-v4.1-flash", "Duplicate bundled entry"),
  ];

  it("keeps provider models in catalog order without duplicates", () => {
    expect(modelOptionsFor(catalog, "opencode-go", "deepseek-v4.1-flash")).toEqual([
      { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1017" },
    ]);
  });

  it("keeps the selected model selectable even when the provider catalog omits it", () => {
    expect(modelOptionsFor(catalog, "opencode-go", "custom-model")).toEqual([
      { id: "custom-model", name: "custom-model" },
      { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1017" },
    ]);
  });

  it("uses a display name from another provider when the selected id is known", () => {
    const options = modelOptionsFor(
      catalog,
      "opencode-go",
      "deepseek/deepseek-v4.1-flash-1017",
    );
    expect(options[0]).toEqual({
      id: "deepseek/deepseek-v4.1-flash-1017",
      name: "DeepSeek V4.1 Flash (OpenRouter)",
    });
  });
});
