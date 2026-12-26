import { describe, expect, it } from "vitest";
import {
  planModelChange,
  selectionMatchesRunning,
  type ModelChangeInput,
} from "./modelSwitch";

const idle: ModelChangeInput = {
  connected: true,
  running: false,
  pendingApprovals: 0,
  runningProvider: "openrouter",
  selectedProvider: "openrouter",
  runningModel: "model-a",
  selectedModel: "model-b",
};

describe("planModelChange", () => {
  it("switches live when only the model changed", () => {
    expect(planModelChange(idle)).toEqual({
      kind: "live",
      model: "model-b",
      provider: "openrouter",
    });
  });

  it("does nothing when the model is unchanged", () => {
    expect(planModelChange({ ...idle, selectedModel: "model-a" })).toEqual({ kind: "none" });
  });

  it("trims the selected model before comparing", () => {
    expect(planModelChange({ ...idle, selectedModel: "  model-a  " })).toEqual({ kind: "none" });
  });

  it("ignores an empty model", () => {
    expect(planModelChange({ ...idle, selectedModel: "   " })).toEqual({ kind: "none" });
  });

  it("blocks while disconnected", () => {
    expect(planModelChange({ ...idle, connected: false })).toEqual({
      kind: "blocked",
      reason: "disconnected",
    });
  });

  it("blocks during an active run", () => {
    expect(planModelChange({ ...idle, running: true })).toEqual({
      kind: "blocked",
      reason: "busy",
    });
  });

  it("blocks while an approval is pending", () => {
    expect(planModelChange({ ...idle, pendingApprovals: 1 })).toEqual({
      kind: "blocked",
      reason: "busy",
    });
  });

  it("restarts when the provider changed too", () => {
    expect(planModelChange({ ...idle, selectedProvider: "openai" })).toEqual({
      kind: "restart",
      model: "model-b",
    });
  });

  it("restarts on a provider change even when the model id is unchanged", () => {
    expect(
      planModelChange({ ...idle, selectedProvider: "openai", selectedModel: "model-a" }),
    ).toEqual({ kind: "restart", model: "model-a" });
  });

  it("switches live before the sidecar reports a provider", () => {
    expect(planModelChange({ ...idle, runningProvider: null, runningModel: null })).toEqual({
      kind: "live",
      model: "model-b",
      provider: "openrouter",
    });
  });

  it("switches live when the provider is unknown but the model is known", () => {
    expect(planModelChange({ ...idle, runningProvider: null })).toEqual({
      kind: "live",
      model: "model-b",
      provider: "openrouter",
    });
  });

  it("blocks before reporting anything when not connected", () => {
    expect(
      planModelChange({ ...idle, connected: false, runningProvider: null, runningModel: null }),
    ).toEqual({ kind: "blocked", reason: "disconnected" });
  });
});

describe("selectionMatchesRunning", () => {
  it("requires both provider and model to match", () => {
    const running = { provider: "nebius", model: "deepseek" };
    expect(selectionMatchesRunning({ provider: "nebius", model: "deepseek" }, running)).toBe(true);
    expect(selectionMatchesRunning({ provider: "openai", model: "deepseek" }, running)).toBe(false);
    expect(selectionMatchesRunning({ provider: "nebius", model: "other" }, running)).toBe(false);
  });

  it("does not match when nothing has been reported yet", () => {
    expect(selectionMatchesRunning({ provider: "nebius", model: "deepseek" }, null)).toBe(false);
  });
});
