import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { VOICE_LEVEL_EVENT } from "../lib/ipc";
import {
  flowDelay,
  followEnvelope,
  phaseSpeed,
  pushLevel,
  ribbonAmplitude,
  sampleLevel,
  type LevelSample,
} from "../lib/voiceMeter";
import { formatVoiceDuration, type VoicePhase } from "../lib/voice";
import { Icon } from "./icons";

interface VoiceControlProps {
  phase: VoicePhase;
  seconds: number;
  /** False when no OpenRouter key is configured. */
  configured: boolean;
  disabled?: boolean;
  onToggle: () => void;
  onCancel: () => void;
}

/**
 * The composer's microphone control.
 *
 * Idle it is a round icon button; while recording it expands into a live
 * waveform pill driven by the captured input level, with a pulsing halo and a
 * duration readout.
 */
export function VoiceControl({
  phase,
  seconds,
  configured,
  disabled = false,
  onToggle,
  onCancel,
}: VoiceControlProps) {
  const recording = phase === "recording";
  const title = recording
    ? "Stop dictating and insert the transcript (Esc cancels)"
    : phase === "starting"
      ? "Waiting for the microphone… click to cancel"
      : phase === "transcribing"
        ? "Transcribing the recording…"
        : configured
          ? "Dictate a prompt with your voice (⌘⇧D)"
          : "Voice prompts need an OpenRouter key";

  return (
    <div
      className={`voice-control${recording ? " is-recording" : ""}${
        phase === "transcribing" ? " is-transcribing" : ""
      }`}
    >
      <button
        type="button"
        className={`voice-button${recording ? " is-recording" : ""}${
          phase === "starting" ? " is-starting" : ""
        }`}
        aria-label={recording ? "Stop dictation" : "Dictate a prompt"}
        aria-pressed={recording}
        title={title}
        disabled={disabled || phase === "transcribing"}
        onClick={phase === "starting" ? onCancel : onToggle}
      >
        {recording ? (
          <>
            <VoiceWave />
            <span className="voice-time">{formatVoiceDuration(seconds)}</span>
          </>
        ) : phase === "transcribing" ? (
          <span className="voice-thinking" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        ) : (
          <Icon name="mic" size={16} />
        )}
      </button>
    </div>
  );
}

/**
 * A mirrored ribbon whose amplitude follows the captured input level.
 *
 * The backend emits a smoothed level ~40 times a second. Each x position reads
 * a slightly older reading the further it sits from the centre, so a syllable
 * crest travels outward instead of the whole pill flashing at once. Silence
 * collapses the ribbon to a faint line; speech swells it and speeds up the
 * scroll, which makes the control read as a real meter rather than a loop.
 */
function VoiceWave() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const context = canvas.getContext("2d");
    if (!context) {
      return;
    }

    const history: LevelSample[] = [];
    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const styles = getComputedStyle(canvas);
    const colorA = styles.getPropertyValue("--danger").trim() || "#ef6b73";
    const colorB = styles.getPropertyValue("--warning").trim() || "#f5a742";
    const host =
      (canvas.closest(".composer") as HTMLElement | null) ??
      canvas.parentElement;

    let alive = true;
    let unlisten: (() => void) | undefined;
    let frame = 0;
    let phase = 0;
    let envelope = 0;
    let lastCss = -1;
    let last = performance.now();
    let width = 0;
    let height = 0;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, rect.width);
      height = Math.max(1, rect.height);
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
    };
    resize();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(resize);
    observer?.observe(canvas);

    pushLevel(history, performance.now(), 0);
    void listen<number>(VOICE_LEVEL_EVENT, (event) => {
      const value = typeof event.payload === "number" ? event.payload : 0;
      pushLevel(history, performance.now(), value);
    })
      .then((stop) => {
        if (alive) {
          unlisten = stop;
        } else {
          stop();
        }
      })
      .catch(() => undefined);

    const animate = (now: number) => {
      if (!alive) {
        return;
      }
      const seconds = Math.min(0.05, Math.max(0, (now - last) / 1000));
      last = now;

      envelope = followEnvelope(envelope, sampleLevel(history, now), seconds);
      if (!reducedMotion) {
        phase += phaseSpeed(envelope);
      }

      drawRibbon(context, {
        width,
        height,
        now,
        phase,
        history,
        colorA,
        colorB,
      });
      if (Math.abs(envelope - lastCss) >= 0.01) {
        lastCss = envelope;
        host?.style.setProperty("--voice-level", envelope.toFixed(3));
      }
      frame = window.requestAnimationFrame(animate);
    };
    frame = window.requestAnimationFrame(animate);

    return () => {
      alive = false;
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      unlisten?.();
      host?.style.removeProperty("--voice-level");
    };
  }, []);

  return <canvas className="voice-wave" ref={canvasRef} aria-hidden="true" />;
}

interface RibbonOptions {
  width: number;
  height: number;
  now: number;
  phase: number;
  history: LevelSample[];
  colorA: string;
  colorB: string;
}

function drawRibbon(
  context: CanvasRenderingContext2D,
  options: RibbonOptions,
): void {
  const { width, height, now, phase, history, colorA, colorB } = options;
  const center = height / 2;
  const step = 0.75;

  const paint = (delay: number, scale: number) => {
    const top: Array<[number, number]> = [];
    const bottom: Array<[number, number]> = [];
    for (let x = 0; x <= width; x += step) {
      const u = width <= 0 ? 0 : (x / width) * 2 - 1;
      const sampled = sampleLevel(history, now - flowDelay(u) - delay);
      const amplitude = ribbonAmplitude(sampled, u) * scale;
      const wobble =
        Math.sin(u * 3.6 + phase) * 0.62 +
        Math.sin(u * 7.1 - phase * 1.35) * 0.38;
      const thickness = amplitude * (0.3 + 0.7 * Math.abs(wobble));
      top.push([x, center - thickness]);
      bottom.push([x, center + thickness]);
    }

    context.beginPath();
    context.moveTo(top[0][0], top[0][1]);
    for (let index = 1; index < top.length; index += 1) {
      context.lineTo(top[index][0], top[index][1]);
    }
    for (let index = bottom.length - 1; index >= 0; index -= 1) {
      context.lineTo(bottom[index][0], bottom[index][1]);
    }
    context.closePath();

    const gradient = context.createLinearGradient(0, 0, width, 0);
    gradient.addColorStop(0, colorA);
    gradient.addColorStop(1, colorB);
    context.fillStyle = gradient;
    context.fill();
  };

  context.clearRect(0, 0, width, height);

  // A quieter, delayed duplicate gives the ribbon a trail.
  context.save();
  context.globalAlpha = 0.22;
  paint(90, 0.6);
  context.restore();

  context.save();
  context.globalAlpha = 0.95;
  paint(0, 1);
  context.restore();

  // Keep the centre tethered when the voice is quiet.
  context.save();
  context.globalAlpha = 0.18;
  context.fillStyle = colorA;
  context.fillRect(0, center - 0.5, width, 1);
  context.restore();
}
