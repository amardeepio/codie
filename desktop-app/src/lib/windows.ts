import { LogicalPosition } from "@tauri-apps/api/dpi";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";

/**
 * Opens an independent Codie window in `workspace`. The window owns its own
 * sidecar and starts a fresh session, so it can run alongside the parent
 * without sharing an RPC stream. The workspace travels in the query string so
 * the new window connects immediately instead of waiting for a manual pick.
 */
export async function openNewWindow(workspace: string): Promise<void> {
  const label = `codie-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const query = new URLSearchParams();
  const trimmed = workspace.trim();
  if (trimmed) {
    query.set("workspace", trimmed);
  }
  const window = new WebviewWindow(label, {
    url: query.toString() ? `/?${query.toString()}` : "/",
    title: "Codie",
    width: 1280,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    center: true,
    titleBarStyle: "overlay",
    hiddenTitle: true,
    trafficLightPosition: new LogicalPosition(18, 24),
  });

  await new Promise<void>((resolve, reject) => {
    window.once("tauri://created", () => resolve());
    window.once("tauri://error", (event) =>
      reject(new Error(String(event.payload ?? "unknown window error"))),
    );
  });
}
