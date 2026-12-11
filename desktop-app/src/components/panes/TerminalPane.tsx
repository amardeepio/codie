import { useCallback, useEffect, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  terminalAck,
  terminalClose,
  terminalOpen,
  terminalResize,
  terminalWrite,
  type TerminalEvent,
} from "../../lib/ipc";
import { decodeTerminalChunk } from "../../lib/terminal";
import { Icon } from "../icons";
import { PaneFrame } from "./PaneFrame";

interface TerminalPaneProps {
  tabId: string;
  workspace: string;
  onClose: () => void;
}

type TerminalStatus = "starting" | "ready" | "exited" | "error";

interface TerminalSessionProps {
  tabId: string;
  workspace: string;
  onStatus: (status: TerminalStatus, message: string) => void;
  onRestart: () => void;
}

const STATUS_LABEL: Record<TerminalStatus, string> = {
  starting: "Starting",
  ready: "Running",
  exited: "Exited",
  error: "Error",
};

const pendingClose = new Map<string, number>();
const activeInstances = new Map<string, number>();

function acquireTerminal(tabId: string) {
  activeInstances.set(tabId, (activeInstances.get(tabId) ?? 0) + 1);
}

function releaseTerminal(tabId: string) {
  const count = (activeInstances.get(tabId) ?? 1) - 1;
  if (count <= 0) {
    activeInstances.delete(tabId);
  } else {
    activeInstances.set(tabId, count);
  }
}

function isTerminalActive(tabId: string): boolean {
  return (activeInstances.get(tabId) ?? 0) > 0;
}

function cancelScheduledClose(tabId: string) {
  const timer = pendingClose.get(tabId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    pendingClose.delete(tabId);
  }
}

function scheduleClose(tabId: string) {
  cancelScheduledClose(tabId);
  const timer = window.setTimeout(() => {
    pendingClose.delete(tabId);
    void terminalClose(tabId).catch(() => undefined);
  }, 200);
  pendingClose.set(tabId, timer);
}

function TerminalSession({ tabId, workspace, onStatus, onRestart }: TerminalSessionProps) {
  const host = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const [localStatus, setLocalStatus] = useState<TerminalStatus>("starting");
  const [localMessage, setLocalMessage] = useState("");
  const reportRef = useRef(onStatus);
  reportRef.current = onStatus;

  useEffect(() => {
    const element = host.current;
    if (!element) {
      return;
    }

    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: false,
      fontFamily:
        'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
      fontSize: 12,
      lineHeight: 1.25,
      scrollback: 5000,
      theme: {
        background: "#0b0d10",
        foreground: "#d6dde6",
        cursor: "#f08a4b",
        cursorAccent: "#0b0d10",
        selectionBackground: "rgba(240, 138, 75, 0.28)",
        black: "#1a1d23",
        red: "#ef6b73",
        green: "#a5d6a7",
        yellow: "#f0b37e",
        blue: "#82aaff",
        magenta: "#c792ea",
        cyan: "#89ddff",
        white: "#d6dde6",
        brightBlack: "#5b6573",
        brightRed: "#ff8790",
        brightGreen: "#b9e7bb",
        brightYellow: "#ffd39e",
        brightBlue: "#a3c4ff",
        brightMagenta: "#e0b0ff",
        brightCyan: "#a8ecff",
        brightWhite: "#f4f7fb",
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    terminalRef.current = terminal;

    const report = (status: TerminalStatus, message = "") => {
      setLocalStatus(status);
      setLocalMessage(message);
      reportRef.current(status, message);
    };

    const channel = new Channel<TerminalEvent>();
    let alive = true;
    channel.onmessage = (event) => {
      if (!alive) {
        return;
      }
      switch (event.type) {
        case "data": {
          const chunk = decodeTerminalChunk(event.data);
          // Acknowledge only once xterm has consumed the chunk, so a flood
          // applies backpressure to the shell instead of queueing in memory.
          terminal.write(chunk, () => {
            if (alive) {
              void terminalAck(tabId, chunk.length).catch(() => undefined);
            }
          });
          break;
        }
        case "exit":
          terminal.write(
            `\r\n[process exited${event.code !== null ? `: ${event.code}` : ""}]\r\n`,
          );
          report("exited", "The shell exited.");
          break;
        case "error":
          report("error", event.message);
          break;
      }
    };

    const input = terminal.onData((data) => {
      void terminalWrite(tabId, data).catch((error: unknown) => {
        report("error", String(error));
      });
    });

    let resizeTimer = 0;
    const resize = () => {
      try {
        fit.fit();
      } catch {
        return;
      }
      if (terminal.cols > 0 && terminal.rows > 0) {
        void terminalResize(tabId, terminal.cols, terminal.rows).catch(() => undefined);
      }
    };
    const observer = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(resize, 60);
    });
    observer.observe(element);

    cancelScheduledClose(tabId);
    acquireTerminal(tabId);
    const frame = window.requestAnimationFrame(() => {
      resize();
      terminal.focus();
    });

    void terminalOpen(tabId, workspace, terminal.cols, terminal.rows, channel)
      .then(() => {
        if (!alive) {
          // The pane closed before the shell finished starting; do not leave an
          // orphan PTY behind unless another instance has already taken over.
          if (!isTerminalActive(tabId)) {
            void terminalClose(tabId).catch(() => undefined);
          }
          return;
        }
        report("ready");
      })
      .catch((error: unknown) => {
        if (alive) {
          report("error", String(error));
        }
      });

    return () => {
      alive = false;
      window.cancelAnimationFrame(frame);
      window.clearTimeout(resizeTimer);
      observer.disconnect();
      input.dispose();
      terminal.dispose();
      terminalRef.current = null;
      releaseTerminal(tabId);
      scheduleClose(tabId);
    };
    // The pane remounts (via key) when the workspace changes or the shell restarts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, workspace]);

  const showOverlay = localStatus === "error" || localStatus === "exited";

  return (
    <div className="terminal-shell">
      <div
        className="terminal-host"
        ref={host}
        onClick={() => terminalRef.current?.focus()}
      />
      {showOverlay ? (
        <div className={`terminal-overlay is-${localStatus}`} role="alert">
          <Icon name={localStatus === "error" ? "close" : "terminal"} size={18} />
          <strong>{localStatus === "error" ? "Terminal error" : "Shell exited"}</strong>
          {localMessage ? <p>{localMessage}</p> : null}
          <button type="button" onClick={onRestart}>
            Restart terminal
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** One PTY-backed shell per tab, presented in the workspace pane. */
export function TerminalPane({ tabId, workspace, onClose }: TerminalPaneProps) {
  const [generation, setGeneration] = useState(0);
  const [status, setStatus] = useState<TerminalStatus>("starting");

  const restart = useCallback(() => {
    setStatus("starting");
    setGeneration((value) => value + 1);
  }, []);

  const report = useCallback((next: TerminalStatus) => {
    setStatus(next);
  }, []);

  return (
    <PaneFrame
      title="Terminal"
      icon="terminal"
      onClose={onClose}
      bodyClassName="pane-body-flush"
      actions={
        <>
          <span className={`terminal-status is-${status}`}>{STATUS_LABEL[status]}</span>
          <button
            type="button"
            className="icon-button plain pane-action"
            title="Restart terminal"
            aria-label="Restart terminal"
            onClick={restart}
          >
            <Icon name="refresh" size={13} />
          </button>
        </>
      }
    >
      <TerminalSession
        key={`${tabId}:${workspace}:${generation}`}
        tabId={tabId}
        workspace={workspace}
        onStatus={report}
        onRestart={restart}
      />
    </PaneFrame>
  );
}
