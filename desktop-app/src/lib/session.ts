/** Resume helpers shared by the desktop session lifecycle. */

/** Minimal session shape needed to decide whether `--resume` is valid. */
export interface ResumableSession {
  sessionId: string;
  persisted: boolean;
}

/**
 * Returns the id to resume, or null when the session has no file yet.
 *
 * A freshly created session holds only the system prompt, so it is deliberately
 * not written to disk until the first conversation message. Resuming it makes
 * the sidecar exit with "no session matches"; `transcriptDepth` covers the
 * window before the next `get_state` reports `persisted`.
 */
export function resumeIdFor(
  info: ResumableSession | null,
  transcriptDepth: number,
): string | null {
  if (!info) {
    return null;
  }
  return info.persisted || transcriptDepth > 0 ? info.sessionId : null;
}

/** Matches the sidecar's startup error for an unknown `--resume` id. */
export function isMissingSessionError(error: unknown): boolean {
  const text = String(error).toLowerCase();
  return text.includes("no session matches") || text.includes("unknown session entry");
}
