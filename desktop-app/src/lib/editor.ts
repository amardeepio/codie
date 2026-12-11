import { useEffect, useState } from "react";
import { editorStatus, type EditorStatus } from "./ipc";

let statusPromise: Promise<EditorStatus> | null = null;

/** Detects the external editor once per window and caches the result. */
export function getEditorStatus(): Promise<EditorStatus> {
  if (!statusPromise) {
    statusPromise = editorStatus().catch(() => ({ vscode: false, vscodePath: null }));
  }
  return statusPromise;
}

export function useEditorStatus(): EditorStatus | null {
  const [status, setStatus] = useState<EditorStatus | null>(null);
  useEffect(() => {
    let alive = true;
    void getEditorStatus().then((value) => {
      if (alive) {
        setStatus(value);
      }
    });
    return () => {
      alive = false;
    };
  }, []);
  return status;
}
