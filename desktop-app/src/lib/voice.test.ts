import { describe, expect, it } from "vitest";
import {
  cleanTranscript,
  formatVoiceDuration,
  mergeTranscript,
  voiceErrorMessage,
} from "./voice";

describe("cleanTranscript", () => {
  it("strips speaker tokens and non-speech annotations", () => {
    expect(cleanTranscript("<|speaker:0|> Hello there.")).toBe("Hello there.");
    expect(cleanTranscript("[noise]")).toBe("");
    expect(cleanTranscript("[Music] Hello [applause].")).toBe("Hello.");
  });

  it("collapses whitespace and stray spaces before punctuation", () => {
    expect(cleanTranscript("  one   two  , three ")).toBe("one two, three");
  });

  it("keeps the recognizer's capitalization", () => {
    expect(cleanTranscript("Open the Settings dialog.")).toBe(
      "Open the Settings dialog.",
    );
  });
});

describe("mergeTranscript", () => {
  it("returns the transcript when the draft is empty", () => {
    expect(mergeTranscript("", "Hello.")).toBe("Hello.");
    expect(mergeTranscript("   \n", "Hello.")).toBe("Hello.");
  });

  it("adds a single space between existing text and the transcript", () => {
    expect(mergeTranscript("Review this", "and run it.")).toBe(
      "Review this and run it.",
    );
  });

  it("does not double a space or newline the draft already has", () => {
    expect(mergeTranscript("Review this ", "and run it.")).toBe(
      "Review this and run it.",
    );
    expect(mergeTranscript("Review this\n", "and run it.")).toBe(
      "Review this\nand run it.",
    );
  });

  it("ignores an empty transcript", () => {
    expect(mergeTranscript("Review this", "  ")).toBe("Review this");
    expect(mergeTranscript("Review this", "[noise]")).toBe("Review this");
  });
});

describe("formatVoiceDuration", () => {
  it("renders m:ss", () => {
    expect(formatVoiceDuration(0)).toBe("0:00");
    expect(formatVoiceDuration(7.9)).toBe("0:07");
    expect(formatVoiceDuration(61)).toBe("1:01");
  });
});

describe("voiceErrorMessage", () => {
  it("points key failures at the login command", () => {
    expect(
      voiceErrorMessage(
        "No OpenRouter key was found for voice prompts. Run `codie auth login openrouter`.",
      ),
    ).toContain("codie auth login openrouter");
  });

  it("adds the microphone settings path", () => {
    expect(
      voiceErrorMessage("The microphone could not be opened."),
    ).toContain("System Settings");
  });

  it("passes other messages through", () => {
    expect(voiceErrorMessage("OpenRouter is rate limiting voice prompts.")).toBe(
      "OpenRouter is rate limiting voice prompts.",
    );
  });
});
