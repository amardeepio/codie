/**
 * Decides how a model change from Settings should be applied.
 *
 * The protocol can switch the model of a running session (`set_model`), but it
 * cannot switch the provider, and it refuses to race an active run. Keeping the
 * decision here means the branch is unit-testable without mounting SessionPane.
 */

export type ModelChangePlan =
  | { kind: "none" }
  | { kind: "blocked"; reason: "disconnected" | "busy" }
  | { kind: "live"; model: string; provider: string }
  | { kind: "restart"; model: string };

export interface ModelChangeInput {
  connected: boolean;
  /** A run is streaming. */
  running: boolean;
  /** Permission requests waiting for an answer. */
  pendingApprovals: number;
  /** Provider the running sidecar is on, or null before it reports one. */
  runningProvider: string | null;
  /** Provider currently selected in Settings. */
  selectedProvider: string;
  /** Model the running sidecar is on, or null before it reports one. */
  runningModel: string | null;
  /** Model currently selected in Settings. */
  selectedModel: string;
}

/**
 * Returns what to do with a model selection.
 *
 * `live` means the sidecar can switch in place. `restart` means the change is
 * bundled with a provider change, which only a new process can apply.
 */
export function planModelChange(input: ModelChangeInput): ModelChangePlan {
  const model = input.selectedModel.trim();
  if (!input.connected) {
    return { kind: "blocked", reason: "disconnected" };
  }
  if (input.running || input.pendingApprovals > 0) {
    return { kind: "blocked", reason: "busy" };
  }
  if (!model) {
    return { kind: "none" };
  }
  // A provider change needs a new process, so the model rides along with it.
  if (input.runningProvider !== null && input.selectedProvider !== input.runningProvider) {
    return { kind: "restart", model };
  }
  // Without a reported provider the sidecar keeps the one it already has, so a
  // live switch is still correct.
  if (input.runningModel !== null && model === input.runningModel) {
    return { kind: "none" };
  }
  return { kind: "live", model, provider: input.runningProvider ?? input.selectedProvider };
}

/** True when the sidecar's reported selection equals the saved selection. */
export function selectionMatchesRunning(
  selection: { provider: string; model: string },
  running: { provider: string; model: string } | null | undefined,
): boolean {
  return Boolean(
    running &&
      running.provider === selection.provider &&
      running.model === selection.model,
  );
}
