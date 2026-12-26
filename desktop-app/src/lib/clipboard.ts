/** Copies text through the async clipboard API, falling back to a selection
 * copy when the webview denies clipboard access. */
export async function copyText(text: string): Promise<void> {
  if (!text) {
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // Fall through to the legacy path.
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand("copy");
  } finally {
    document.body.removeChild(area);
  }
}

/** Reads text from the clipboard, with a legacy fallback for WebKit. */
export async function readClipboardText(): Promise<string> {
  if (navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      // Fall through to the legacy path.
    }
  }
  const area = document.createElement("textarea");
  area.value = "";
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.focus();
  try {
    const ok = document.execCommand("paste");
    if (ok) {
      return area.value;
    }
  } catch {
    // Clipboard access was denied; fall through to the error below.
  } finally {
    document.body.removeChild(area);
  }
  throw new Error("Clipboard paste is blocked in this window. Use ⌘V instead.");
}
