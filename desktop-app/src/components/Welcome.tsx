import { useEffect, useMemo, useState } from "react";
import codieLogo from "../assets/codie.svg";
import { workspaceSuggestions, type WorkspaceSuggestion } from "../lib/ipc";
import { Icon, type IconName } from "./icons";

interface WelcomeProps {
  connected: boolean;
  connecting: boolean;
  cwd: string;
  dirty: boolean;
  displayName: string;
  onSuggestion: (prompt: string) => void;
  onBrowseWorkspace: () => void;
}

interface Suggestion {
  icon: IconName;
  title: string;
  description: string;
  prompt: string;
}

const FALLBACK: Suggestion[] = [
  {
    icon: "chart",
    title: "Map this workspace",
    description: "Get oriented: layout, entry points, and structure.",
    prompt:
      "Give me a tour of this workspace. Outline the directory layout, the main entry points, and how the pieces fit together.",
  },
  {
    icon: "search",
    title: "Find the main entry points",
    description: "Locate the files that start the app and trace the boot path.",
    prompt:
      "Find the main entry points in this workspace, then trace what happens at startup step by step.",
  },
  {
    icon: "flask",
    title: "Assess test coverage",
    description: "Identify what is tested and where coverage is thin.",
    prompt:
      "Assess the test coverage in this workspace: what is tested, what is missing, and where a first test would add the most value.",
  },
  {
    icon: "shield",
    title: "Review config and secrets",
    description: "Inspect settings and check for committed credentials.",
    prompt:
      "Review the configuration in this workspace and check for committed secrets, unsafe defaults, or missing environment setup.",
  },
  {
    icon: "branch",
    title: "Review recent Git history",
    description: "Summarize recent commits and what changed.",
    prompt:
      "Summarize the recent Git history in this workspace: what changed recently and whether anything looks incomplete.",
  },
  {
    icon: "file",
    title: "Explain the documentation",
    description: "Summarize the docs, or flag that setup notes are missing.",
    prompt:
      "Explain the documentation in this workspace. If setup or usage notes are missing, say what should be written first.",
  },
];

const ICON_NAMES = new Set<IconName>([
  "chart",
  "flask",
  "branch",
  "terminal",
  "file",
  "search",
  "shield",
  "globe",
  "spark",
  "edit",
  "folder",
]);

let instanceCounter = 0;

export function Welcome({
  connected,
  connecting,
  cwd,
  dirty,
  displayName,
  onSuggestion,
  onBrowseWorkspace,
}: WelcomeProps) {
  const [instance] = useState(() => {
    instanceCounter += 1;
    return instanceCounter;
  });
  const [pool, setPool] = useState<Suggestion[]>(FALLBACK);

  useEffect(() => {
    if (!cwd) {
      return;
    }
    let cancelled = false;
    void workspaceSuggestions(cwd, dirty)
      .then((list) => {
        if (cancelled) {
          return;
        }
        const mapped = list.map(toSuggestion).filter((item): item is Suggestion => item !== null);
        if (mapped.length >= 4) {
          setPool(mapped);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cwd, dirty]);

  const suggestions = useMemo(() => pick(pool, instance), [instance, pool]);
  const greeting = greetingForHour(new Date().getHours());

  return (
    <div className="welcome">
      <div className="welcome-mark">
        <span className="welcome-glow" aria-hidden="true" />
        <img src={codieLogo} alt="" aria-hidden="true" />
      </div>
      <h1>
        {greeting}
        {displayName ? `, ${displayName}` : ""}.
      </h1>
      <p className="welcome-sub">
        {connected && cwd ? (
          <>
            Connected to <code>{cwd}</code>. Ask anything to inspect, edit, or refactor this
            codebase.
          </>
        ) : connecting ? (
          <>Starting the sidecar and opening your workspace…</>
        ) : (
          <>Pick a workspace to start inspecting, editing, or refactoring code.</>
        )}
      </p>

      {!connected && !connecting ? (
        <button type="button" className="button primary welcome-open" onClick={onBrowseWorkspace}>
          Open a workspace…
        </button>
      ) : null}

      <div className="suggestion-grid">
        {suggestions.map((suggestion) => (
          <button
            key={suggestion.title}
            type="button"
            className="suggestion-card"
            disabled={!connected}
            onClick={() => onSuggestion(suggestion.prompt)}
          >
            <span className="suggestion-icon">
              <Icon name={suggestion.icon} size={15} />
            </span>
            <span className="suggestion-copy">
              <strong>{suggestion.title}</strong>
              <span>{suggestion.description}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

function toSuggestion(raw: WorkspaceSuggestion): Suggestion | null {
  const title = raw.title.trim();
  const prompt = raw.prompt.trim();
  if (!title || !prompt) {
    return null;
  }
  const icon = ICON_NAMES.has(raw.icon as IconName) ? (raw.icon as IconName) : "spark";
  return {
    icon,
    title,
    description: raw.description.trim(),
    prompt,
  };
}

/**
 * Keep "Map this workspace" pinned first and rotate three of the remaining
 * prompts so consecutive sessions surface different suggestions.
 */
function pick(pool: Suggestion[], seed: number): Suggestion[] {
  if (pool.length <= 4) {
    return pool;
  }
  const [first, ...rest] = pool;
  const offset = seed % rest.length;
  const rotated = [...rest.slice(offset), ...rest.slice(0, offset)];
  return [first, ...rotated.slice(0, 3)];
}

function greetingForHour(hour: number): string {
  if (hour < 5) {
    return "Good night";
  }
  if (hour < 12) {
    return "Good morning";
  }
  if (hour < 18) {
    return "Good afternoon";
  }
  return "Good evening";
}
