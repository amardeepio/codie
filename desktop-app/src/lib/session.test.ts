import { describe, expect, it } from "vitest";
import { isMissingSessionError, resumeIdFor } from "./session";

describe("resumeIdFor", () => {
  it("does not resume a missing session", () => {
    expect(resumeIdFor(null, 0)).toBeNull();
  });

  it("does not resume a fresh session with no transcript", () => {
    expect(resumeIdFor({ sessionId: "abc", persisted: false }, 0)).toBeNull();
  });

  it("resumes once the transcript has messages", () => {
    expect(resumeIdFor({ sessionId: "abc", persisted: false }, 2)).toBe("abc");
  });

  it("resumes a persisted session even before history loads", () => {
    expect(resumeIdFor({ sessionId: "abc", persisted: true }, 0)).toBe("abc");
  });
});

describe("isMissingSessionError", () => {
  it("recognizes the sidecar resume failure", () => {
    expect(
      isMissingSessionError(
        "codie exited before the handshake completed: error: session error: no session matches `18eb3700632ff690-0000` in /tmp/sessions",
      ),
    ).toBe(true);
    expect(isMissingSessionError("session error: unknown session entry deadbeef")).toBe(true);
  });

  it("ignores unrelated failures", () => {
    expect(isMissingSessionError("codie did not respond within 20s")).toBe(false);
    expect(isMissingSessionError("no API key for nebius")).toBe(false);
  });
});
