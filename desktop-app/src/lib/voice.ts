/** Voice prompt helpers: transcript cleanup, draft merging, and error copy. */

export type VoicePhase = "idle" | "starting" | "recording" | "transcribing";

const LANGUAGE_KEY = "codie.voice.language";

/** BCP-47 tag for dictation, or an empty string to let the model detect it. */
export function loadVoiceLanguage(): string {
  try {
    return localStorage.getItem(LANGUAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveVoiceLanguage(language: string): void {
  try {
    if (language) {
      localStorage.setItem(LANGUAGE_KEY, language);
    } else {
      localStorage.removeItem(LANGUAGE_KEY);
    }
  } catch {
    // Storage can be unavailable; the model still auto-detects.
  }
}

const SPEAKER_TAG = /<\|speaker:\d+\|>/g;
const NON_SPEECH = /\[(?:noise|music|silence|inaudible|applause|laughter)\]/gi;

/**
 * Normalizes a raw transcript before it reaches the composer.
 *
 * Some recognizers prefix speaker tokens or emit `[noise]` for silence; none of
 * that belongs in a prompt. Whitespace is collapsed and stray spaces before
 * punctuation are removed, but the model's capitalization is kept.
 */
export function cleanTranscript(text: string): string {
  return text
    .replace(SPEAKER_TAG, " ")
    .replace(NON_SPEECH, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ +([.,!?;:])/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Appends a transcript to the draft, adding a separator only when needed. */
export function mergeTranscript(draft: string, transcript: string): string {
  const text = cleanTranscript(transcript);
  if (!text) {
    return draft;
  }
  if (!draft.trim()) {
    return text;
  }
  if (/\s$/.test(draft)) {
    return `${draft}${text}`;
  }
  return `${draft} ${text}`;
}

/** `m:ss` for the recording timer. */
export function formatVoiceDuration(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * Turns backend failures into copy that tells the user what to do next.
 *
 * The Rust side already writes actionable messages; this adds the missing
 * System Settings path for microphone failures and the login command for keys.
 */
export function voiceErrorMessage(error: unknown): string {
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : String(error ?? "");
  if (/no openrouter key/i.test(raw)) {
    return "Voice prompts need an OpenRouter key. Run `codie auth login openrouter` (or set OPENROUTER_API_KEY), then try again.";
  }
  if (/microphone|input device|audio input|capturing audio/i.test(raw)) {
    return `${raw} Check System Settings → Privacy & Security → Microphone.`;
  }
  return raw || "Voice input failed.";
}
