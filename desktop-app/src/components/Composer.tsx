import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { CodeEditor, type SlashCommand } from "./CodeEditor";
import { AttachmentTray } from "./AttachmentTray";
import { Icon } from "./icons";
import { VoiceControl } from "./VoiceControl";
import type { AttachmentInput } from "../lib/ipc";
import { pickAttachments, voiceCancel, voiceStart, voiceStatus, voiceStop } from "../lib/ipc";
import { loadVoiceLanguage, mergeTranscript, voiceErrorMessage, type VoicePhase } from "../lib/voice";
import {
  addAttachments,
  draftFromFile,
  draftFromPath,
  formatBytes,
  removeAttachment,
  revokePreview,
  toAttachmentInputs,
  type AttachmentDraft,
} from "../lib/attachments";

export interface QueuedMessage {
  id: number;
  text: string;
}

interface ComposerProps {
  connected: boolean;
  running: boolean;
  focusSignal: number;
  queued: QueuedMessage[];
  autoApprove: boolean;
  planMode: boolean;
  /** False when the sidecar predates the `plan_mode` capability. */
  planModeSupported: boolean;
  planBusy: boolean;
  sidecarVersion: string;
  target: string;
  workspace: string;
  /** Stable tab id; when set, the draft survives an app restart. */
  draftKey?: string;
  active?: boolean;
  onSend: (text: string, attachments: AttachmentInput[]) => Promise<boolean> | boolean;
  onSteer: (text: string, attachments: AttachmentInput[]) => Promise<boolean> | boolean;
  onFollowUp: (text: string, attachments: AttachmentInput[]) => Promise<boolean> | boolean;
  onStop: () => void;
  onOpenDetails: () => void;
  onPlanModeChange: (enabled: boolean) => void;
  onNewSession?: () => void;
  onOpenSettings?: () => void;
  onCycleTheme?: () => void;
  onCompact?: () => void;
  onTree?: () => void;
  onUsage?: () => void;
  onClone?: () => void;
  onFork?: () => void;
}

type Mode = "steer" | "follow-up";

export function Composer({
  connected,
  running,
  focusSignal,
  queued,
  autoApprove,
  planMode,
  planModeSupported,
  planBusy,
  sidecarVersion,
  target,
  workspace,
  draftKey,
  active = true,
  onSend,
  onSteer,
  onFollowUp,
  onStop,
  onOpenDetails,
  onPlanModeChange,
  onNewSession,
  onOpenSettings,
  onCycleTheme,
  onCompact,
  onTree,
  onUsage,
  onClone,
  onFork,
}: ComposerProps) {
  const draftStorageKey = draftKey ? `codie.draft.${draftKey}` : null;
  const [text, setText] = useState(() =>
    draftStorageKey ? (localStorage.getItem(draftStorageKey) ?? "") : "",
  );
  const [mode, setMode] = useState<Mode>("steer");
  const [attachments, setAttachments] = useState<AttachmentDraft[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [seedSignal, setSeedSignal] = useState(0);
  const [voicePhase, setVoicePhase] = useState<VoicePhase>("idle");
  const [voiceSeconds, setVoiceSeconds] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceConfigured, setVoiceConfigured] = useState(true);
  const voicePhaseRef = useRef<VoicePhase>(voicePhase);
  voicePhaseRef.current = voicePhase;

  // The editor can seed a prompt ("Ask Codie about the selection", "Add to
  // context"). Append it to the draft and focus the composer.
  useEffect(() => {
    const onInsert = (event: Event) => {
      if (!active) {
        return;
      }
      const detail = (event as CustomEvent<{ text?: string; workspace?: string }>).detail;
      if (!detail?.text) {
        return;
      }
      if (detail.workspace && detail.workspace !== workspace) {
        return;
      }
      const incoming = detail.text;
      setText((current) =>
        current.trim() ? `${current.replace(/\s+$/, "")}\n\n${incoming}` : incoming,
      );
      setSeedSignal((value) => value + 1);
    };
    window.addEventListener("codie-composer-insert", onInsert);
    return () => window.removeEventListener("codie-composer-insert", onInsert);
  }, [active, workspace]);

  useEffect(() => {
    if (!draftStorageKey) {
      return;
    }
    const handle = window.setTimeout(() => {
      if (text) {
        localStorage.setItem(draftStorageKey, text);
      } else {
        localStorage.removeItem(draftStorageKey);
      }
    }, 200);
    return () => window.clearTimeout(handle);
  }, [draftStorageKey, text]);

  const addDrafts = useCallback((incoming: AttachmentDraft[]) => {
    setAttachments((current) => {
      const { next, error } = addAttachments(current, incoming);
      setAttachmentError(error);
      return next;
    });
  }, []);

  const addPaths = useCallback(
    (paths: string[]) => {
      if (paths.length === 0) {
        return;
      }
      addDrafts(paths.map((path) => draftFromPath(path)));
    },
    [addDrafts],
  );

  const addFiles = useCallback(
    async (files: File[]) => {
      const drafts: AttachmentDraft[] = [];
      let error: string | null = null;
      for (const file of files) {
        try {
          drafts.push(await draftFromFile(file));
        } catch (reason) {
          error = String(reason instanceof Error ? reason.message : reason);
        }
      }
      if (drafts.length > 0) {
        addDrafts(drafts);
      }
      if (error) {
        setAttachmentError(error);
      }
    },
    [addDrafts],
  );

  const attachFiles = useCallback(async () => {
    try {
      // The picker runs in Rust so the chosen paths are the ones the backend
      // will accept as attachments outside the workspace.
      addPaths(await pickAttachments());
    } catch {
      // Cancelled dialogs are not errors.
    }
  }, [active, addPaths]);

  const reference = useCallback(async () => {
    try {
      const selection = await openDialog({
        multiple: false,
        title: "Reference a file",
      });
      if (typeof selection !== "string") {
        return;
      }
      setText((current) => {
        const prefix = current && !current.endsWith(" ") ? `${current} ` : current;
        return `${prefix}\`${selection}\` `;
      });
    } catch {
      // Cancelled dialogs and unavailable pickers are not errors.
    }
  }, []);

  const onPaste = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>) => {
      const items = Array.from(event.clipboardData?.items ?? []);
      const files = items
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is File => Boolean(file));
      if (files.length === 0) {
        return;
      }
      event.preventDefault();
      void addFiles(files);
    },
    [addFiles],
  );

  // Voice prompts: native capture happens in Rust, so the webview never asks
  // for the microphone. The transcript arrives after recording stops.
  useEffect(() => {
    if (!connected) {
      return;
    }
    let cancelled = false;
    void voiceStatus()
      .then((status) => {
        if (!cancelled) {
          setVoiceConfigured(status.configured);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [connected]);

  const stopVoice = useCallback(async () => {
    if (voicePhaseRef.current !== "recording") {
      return;
    }
    setVoicePhase("transcribing");
    try {
      const result = await voiceStop();
      setText((current) => mergeTranscript(current, result.text));
      setSeedSignal((value) => value + 1);
    } catch (error) {
      setVoiceError(voiceErrorMessage(error));
    } finally {
      setVoicePhase("idle");
      setVoiceSeconds(0);
    }
  }, []);

  const startVoice = useCallback(async () => {
    if (!connected || voicePhaseRef.current !== "idle") {
      return;
    }
    if (!voiceConfigured) {
      setVoiceError(
        voiceErrorMessage(
          "No OpenRouter key was found for voice prompts. Run `codie auth login openrouter`.",
        ),
      );
      return;
    }
    setVoiceError(null);
    setVoicePhase("starting");
    try {
      await voiceStart(loadVoiceLanguage() || null);
      setVoicePhase("recording");
      setVoiceSeconds(0);
    } catch (error) {
      setVoicePhase("idle");
      const message = voiceErrorMessage(error);
      if (!/cancelled/i.test(message)) {
        setVoiceError(message);
      }
    }
  }, [connected, voiceConfigured]);

  const toggleVoice = useCallback(() => {
    if (voicePhaseRef.current === "recording") {
      void stopVoice();
    } else if (voicePhaseRef.current === "idle") {
      void startVoice();
    }
  }, [startVoice, stopVoice]);

  const cancelVoice = useCallback(() => {
    if (
      voicePhaseRef.current !== "recording" &&
      voicePhaseRef.current !== "starting"
    ) {
      return;
    }
    setVoicePhase("idle");
    setVoiceSeconds(0);
    void voiceCancel().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (voicePhase !== "recording") {
      return;
    }
    const startedAt = Date.now();
    const handle = window.setInterval(() => {
      setVoiceSeconds((Date.now() - startedAt) / 1000);
    }, 250);
    return () => window.clearInterval(handle);
  }, [voicePhase]);

  // The backend caps recordings at 60 s; stop a moment before so the last
  // words still reach the recognizer.
  useEffect(() => {
    if (voicePhase === "recording" && voiceSeconds >= 59.5) {
      void stopVoice();
    }
  }, [stopVoice, voicePhase, voiceSeconds]);

  useEffect(() => {
    if (!active) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && voicePhaseRef.current === "recording") {
        event.preventDefault();
        cancelVoice();
        return;
      }
      if (event.key === "Escape" && voicePhaseRef.current === "starting") {
        event.preventDefault();
        cancelVoice();
        return;
      }
      if (event.metaKey && event.shiftKey && event.key.toLowerCase() === "d") {
        event.preventDefault();
        toggleVoice();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, cancelVoice, toggleVoice]);

  // Leaving the tab stops a recording; the transcript belongs to the tab that
  // started it.
  useEffect(() => {
    if (active || voicePhaseRef.current !== "recording") {
      return;
    }
    setVoicePhase("idle");
    setVoiceSeconds(0);
    void voiceCancel().catch(() => undefined);
  }, [active]);

  useEffect(
    () => () => {
      if (voicePhaseRef.current !== "idle") {
        void voiceCancel().catch(() => undefined);
      }
    },
    [],
  );

  // Tauri forwards native file drops; the DOM drop event does not carry paths.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!active) {
          return;
        }
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setDragActive(true);
        } else if (payload.type === "drop") {
          setDragActive(false);
          addPaths(payload.paths);
        } else {
          setDragActive(false);
        }
      })
      .then((stop) => {
        if (disposed) {
          stop();
        } else {
          unlisten = stop;
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [addPaths]);

  const submit = useCallback(async () => {
    const message = text.trim();
    const inputs = toAttachmentInputs(attachments);
    if (!connected || (!message && inputs.length === 0)) {
      return;
    }
    const ok = running
      ? mode === "steer"
        ? await onSteer(message, inputs)
        : await onFollowUp(message, inputs)
      : await onSend(message, inputs);
    if (!ok) {
      return;
    }
    setText("");
    attachments.forEach(revokePreview);
    setAttachments([]);
    setAttachmentError(null);
  }, [attachments, connected, mode, onFollowUp, onSend, onSteer, running, text]);

  const remove = useCallback((id: string) => {
    setAttachments((current) => removeAttachment(current, id));
  }, []);

  const slashCommands = useMemo<SlashCommand[]>(() => {
    const commands: SlashCommand[] = [
      {
        id: "new",
        label: "New session",
        description: "Start a fresh session in this workspace",
        run: () => onNewSession?.(),
      },
      {
        id: "settings",
        label: "Settings",
        description: "Open provider, model, and theme settings",
        run: () => onOpenSettings?.(),
      },
      {
        id: "theme",
        label: "Cycle theme",
        description: "Switch to the next color theme",
        run: () => onCycleTheme?.(),
      },
      {
        id: "details",
        label: "Toggle inspector",
        description: "Show or hide the right details panel",
        run: onOpenDetails,
      },
      {
        id: "stop",
        label: "Stop run",
        description: "Abort the active run",
        run: onStop,
      },
      {
        id: "compact",
        label: "Compact context",
        description: "Summarize the older context in place",
        run: () => onCompact?.(),
      },
      {
        id: "tree",
        label: "Session tree",
        description: "Switch branches or fork an entry",
        run: () => onTree?.(),
      },
      {
        id: "usage",
        label: "Usage",
        description: "Token, cache, and cost totals for this branch",
        run: () => onUsage?.(),
      },
      {
        id: "clone",
        label: "Clone session",
        description: "Copy this session into a new file",
        run: () => onClone?.(),
      },
      {
        id: "fork",
        label: "Fork current branch",
        description: "Copy the current branch into a new session",
        run: () => onFork?.(),
      },
      {
        id: "clear",
        label: "Clear draft",
        description: "Clear the composer text and attachments",
        run: () => {
          setText("");
          attachments.forEach(revokePreview);
          setAttachments([]);
        },
      },
      {
        id: "help",
        label: "Help",
        description: "Show composer keyboard shortcuts",
        run: () =>
          setText(
            "Enter sends · Shift+Enter newline · @ references a file · / runs a command · ⌘K palette",
          ),
      },
    ];
    return commands.filter((command) => command.id !== "new" || Boolean(onNewSession));
  }, [
    attachments,
    onClone,
    onCompact,
    onCycleTheme,
    onFork,
    onNewSession,
    onOpenDetails,
    onOpenSettings,
    onStop,
    onTree,
    onUsage,
  ]);

  const placeholder = !connected
    ? "Connecting to the workspace…"
    : running
      ? mode === "steer"
        ? "Steer the run with extra guidance…"
        : "Queue a follow-up for after this run…"
      : planMode
        ? "Ask Codie to inspect, explain, or plan this repository…"
        : "Ask Codie to read, edit, or explain this repository…";

  const submitLabel = running ? (mode === "steer" ? "Steer" : "Queue") : "Send";
  const canSubmit =
    connected &&
    voicePhase === "idle" &&
    (text.trim().length > 0 || attachments.length > 0);
  const totalImageBytes = attachments.reduce(
    (sum, item) => sum + (item.kind === "image" ? item.bytes : 0),
    0,
  );

  return (
    <div
      className="composer-dock"
      onPaste={onPaste}
      onDragEnter={() => setDragActive(true)}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={() => setDragActive(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragActive(false);
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length > 0) {
          void addFiles(files);
        }
      }}
    >
      {dragActive ? (
        <div className="composer-drop" aria-hidden="true">
          <Icon name="plus" size={20} />
          <span>Drop images or files to attach</span>
        </div>
      ) : null}

      {queued.length > 0 ? (
        <div className="composer-queue" aria-label="Queued follow-ups">
          <span className="queue-label">Queued</span>
          {queued.map((item) => (
            <span className="queue-chip" key={item.id}>
              {item.text.split("\n", 1)[0].slice(0, 80)}
            </span>
          ))}
        </div>
      ) : null}

      <AttachmentTray attachments={attachments} onRemove={remove} />

      {attachmentError ? (
        <div className="composer-attachment-error" role="alert">
          <span>{attachmentError}</span>
          <button
            type="button"
            className="link-button"
            onClick={() => setAttachmentError(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {voiceError ? (
        <div className="composer-attachment-error" role="alert">
          <span>{voiceError}</span>
          <button
            type="button"
            className="link-button"
            onClick={() => setVoiceError(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <div
        className={`composer${connected ? "" : " is-disabled"}${
          voicePhase === "recording" ? " is-recording" : ""
        }`}
      >
        <CodeEditor
          value={text}
          placeholder={placeholder}
          disabled={!connected}
          focusSignal={focusSignal + seedSignal}
          workspace={workspace}
          slashCommands={slashCommands}
          onChange={setText}
          onSubmit={() => void submit()}
        />
        <div className="composer-bar">
          <div className="composer-tools">
            <button
              type="button"
              className="composer-chip"
              disabled={!connected}
              title="Attach images or files"
              onClick={() => void attachFiles()}
            >
              <Icon name="plus" size={13} />
              Attach
            </button>
            <button
              type="button"
              className="composer-chip"
              disabled={!connected}
              title="Reference a file from the workspace"
              onClick={() => void reference()}
            >
              <Icon name="at" size={13} />
              Reference
            </button>
            <button
              type="button"
              className="composer-chip"
              disabled
              title="Web search is not available in this build"
            >
              <Icon name="globe" size={13} />
              Web Search
            </button>
            <button
              type="button"
              className={`composer-chip autonomy${autoApprove ? " is-open" : ""}`}
              title={
                autoApprove
                  ? "Auto-approve is on — click to review sandbox settings"
                  : "Codie asks before mutating tools — click to review sandbox settings"
              }
              onClick={onOpenDetails}
            >
              <Icon name="shield" size={13} />
              <span className="autonomy-dot" aria-hidden="true" />
              {autoApprove ? "Full Autonomy" : "Safe Autonomy"}
            </button>
            <label
              className={`plan-switch${planMode ? " is-on" : ""}${planBusy ? " is-busy" : ""}${planModeSupported ? "" : " is-disabled"}`}
              title={
                planModeSupported
                  ? planMode
                    ? "Plan mode is on — switch to Build (⌘⇧P)"
                    : "Build mode — switch to Plan (⌘⇧P)"
                  : `Plan mode needs a newer codie sidecar — this one is ${sidecarVersion || "unknown"}`
              }
            >
              <input
                type="checkbox"
                className="plan-switch-input"
                checked={planMode}
                disabled={planBusy || !planModeSupported}
                onChange={(event) => onPlanModeChange(event.target.checked)}
              />
              <span className="plan-switch-track" aria-hidden="true">
                <span className="plan-switch-knob" />
              </span>
              <span className="plan-switch-label">Plan</span>
            </label>
          </div>

          <div className="composer-submit">
            <span className="composer-hint">
              {voicePhase === "recording" ? (
                "Recording · click the mic to stop · Esc to cancel"
              ) : voicePhase === "transcribing" ? (
                "Transcribing your recording…"
              ) : (
                <>
                  {attachments.length > 0
                    ? `${attachments.length} attached${totalImageBytes > 0 ? ` · ${formatBytes(totalImageBytes)}` : ""}`
                    : null}
                  {attachments.length > 0 ? " · " : ""}
                  Shift + <kbd>↵</kbd> for newline
                </>
              )}
            </span>
            {running ? (
              <div className="composer-mode" role="group" aria-label="Message behavior">
                <button
                  type="button"
                  className={mode === "steer" ? "is-active" : ""}
                  aria-pressed={mode === "steer"}
                  onClick={() => setMode("steer")}
                >
                  Steer
                </button>
                <button
                  type="button"
                  className={mode === "follow-up" ? "is-active" : ""}
                  aria-pressed={mode === "follow-up"}
                  onClick={() => setMode("follow-up")}
                >
                  Queue
                </button>
              </div>
            ) : null}
            {running ? (
              <button type="button" className="button ghost" onClick={onStop}>
                Stop
              </button>
            ) : null}
            <VoiceControl
              phase={voicePhase}
              seconds={voiceSeconds}
              configured={voiceConfigured}
              disabled={!connected}
              onToggle={toggleVoice}
              onCancel={cancelVoice}
            />
            <button
              type="button"
              className="button primary send-button"
              disabled={!canSubmit}
              onClick={() => void submit()}
            >
              {submitLabel}
              <span className="send-key">↵</span>
            </button>
          </div>
        </div>
      </div>

      <div className="composer-meta">
        <span>
          Sidecar: {sidecarVersion || "—"} <span className="meta-sep">•</span> Target:{" "}
          {target || "—"}
        </span>
        <span className="meta-hint">@ files · / commands · Esc to close modals</span>
      </div>
    </div>
  );
}
