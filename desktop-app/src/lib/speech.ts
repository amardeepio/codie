import { useEffect, useState } from "react";
import { speakText, speechActive, stopSpeaking } from "./ipc";

/** How often the reader asks whether the synthesizer is still talking. */
const POLL_MS = 350;

let currentId: string | null = null;
let generation = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

/** The entry currently being read, if any. */
export function currentSpeechId(): string | null {
  return currentId;
}

export function subscribeSpeech(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Starts or stops reading one transcript entry.
 *
 * Only one entry plays at a time: starting another replaces it, and the
 * previous waiter exits on the generation change. The backend child is tracked
 * by polling so the button resets even if the system stops on its own.
 */
export async function toggleSpeech(id: string, markdown: string): Promise<void> {
  if (currentId === id) {
    await stopSpeech();
    return;
  }

  const text = speechText(markdown);
  if (!text) {
    return;
  }

  const mine = ++generation;
  await stopSpeaking().catch(() => undefined);
  try {
    await speakText(text);
  } catch {
    if (mine === generation) {
      currentId = null;
      notify();
    }
    return;
  }
  if (mine !== generation) {
    return;
  }
  currentId = id;
  notify();
  void track(id, mine);
}

/** Stops whatever is being read. Safe when nothing is playing. */
export async function stopSpeech(): Promise<void> {
  generation += 1;
  currentId = null;
  notify();
  await stopSpeaking().catch(() => undefined);
}

async function track(id: string, mine: number): Promise<void> {
  while (generation === mine && currentId === id) {
    await new Promise((resolve) => window.setTimeout(resolve, POLL_MS));
    let active = false;
    try {
      active = await speechActive();
    } catch {
      active = false;
    }
    if (!active) {
      if (generation === mine && currentId === id) {
        currentId = null;
        notify();
      }
      return;
    }
  }
}

/** Subscribes one message's button to the shared reader state. */
export function useSpeech(id: string | null): boolean {
  const [speaking, setSpeaking] = useState(() => id !== null && currentId === id);

  useEffect(() => {
    if (id === null) {
      setSpeaking(false);
      return;
    }
    const sync = () => setSpeaking(currentId === id);
    sync();
    return subscribeSpeech(sync);
  }, [id]);

  return speaking;
}

/**
 * Converts assistant markdown into something worth listening to.
 *
 * Code fences, images, URLs, tables, and math are dropped or reduced to their
 * readable text; emphasis markers and list bullets are removed so the reader
 * does not dictate punctuation.
 */
export function speechText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<https?:\/\/[^>]+>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/\$[^$\n]+\$/g, " ")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, "")
    .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, " ")
    .replace(/\|/g, " ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
