import { beforeEach, describe, expect, it } from "vitest";
import {
  clearModelOverride,
  loadModelOverride,
  overrideKey,
  sameSelection,
  saveModelOverride,
} from "./modelOverrides";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: memoryStorage(),
  });
});

describe("model overrides", () => {
  it("round-trips an override per workspace", () => {
    saveModelOverride("/work/app", { provider: "openrouter", model: "model-a" });

    expect(loadModelOverride("/work/app")).toEqual({
      provider: "openrouter",
      model: "model-a",
    });
    expect(loadModelOverride("/work/other")).toBeNull();
  });

  it("keeps two workspaces independent", () => {
    saveModelOverride("/work/app", { provider: "openrouter", model: "model-a" });
    saveModelOverride("/work/other", { provider: "openai", model: "model-b" });

    expect(loadModelOverride("/work/app")?.model).toBe("model-a");
    expect(loadModelOverride("/work/other")?.model).toBe("model-b");
  });

  it("trims the workspace and the values", () => {
    saveModelOverride("  /work/app  ", { provider: " openrouter ", model: " model-a " });

    expect(loadModelOverride("/work/app")).toEqual({
      provider: "openrouter",
      model: "model-a",
    });
  });

  it("clears an override", () => {
    saveModelOverride("/work/app", { provider: "openrouter", model: "model-a" });
    clearModelOverride("/work/app");

    expect(loadModelOverride("/work/app")).toBeNull();
  });

  it("ignores an empty workspace", () => {
    saveModelOverride("   ", { provider: "openrouter", model: "model-a" });

    expect(loadModelOverride("")).toBeNull();
    expect(localStorage.getItem(overrideKey(""))).toBeNull();
  });

  it("refuses to store an incomplete selection", () => {
    saveModelOverride("/work/app", { provider: "openrouter", model: "  " });
    saveModelOverride("/work/app", { provider: "", model: "model-a" });

    expect(loadModelOverride("/work/app")).toBeNull();
  });

  it("treats a malformed stored value as no override", () => {
    localStorage.setItem(overrideKey("/work/app"), "{not json");
    expect(loadModelOverride("/work/app")).toBeNull();

    localStorage.setItem(overrideKey("/work/app"), JSON.stringify({ provider: "openrouter" }));
    expect(loadModelOverride("/work/app")).toBeNull();
  });

  it("survives storage failures", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
        removeItem: () => {
          throw new Error("denied");
        },
      },
    });

    expect(() => saveModelOverride("/work/app", { provider: "p", model: "m" })).not.toThrow();
    expect(() => clearModelOverride("/work/app")).not.toThrow();
    expect(loadModelOverride("/work/app")).toBeNull();
  });
});

describe("sameSelection", () => {
  it("compares provider and model", () => {
    expect(sameSelection({ provider: "p", model: "m" }, { provider: "p", model: "m" })).toBe(true);
    expect(sameSelection({ provider: "p", model: "m" }, { provider: "p", model: "n" })).toBe(false);
    expect(sameSelection({ provider: "p", model: "m" }, { provider: "q", model: "m" })).toBe(false);
  });

  it("treats null as a distinct state", () => {
    expect(sameSelection(null, null)).toBe(true);
    expect(sameSelection(null, { provider: "p", model: "m" })).toBe(false);
    expect(sameSelection({ provider: "p", model: "m" }, null)).toBe(false);
  });
});
