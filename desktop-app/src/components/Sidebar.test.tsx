import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../lib/ipc";
import { Sidebar } from "./Sidebar";

const session: SessionSummary = {
  id: "18e7e4771d107fc4-000e",
  name: null,
  cwd: "/tmp/project",
  path: "/tmp/project/18e7e4771d107fc4-000e.jsonl",
  createdAt: "2026-11-25T10:00:00.000Z",
  updatedAt: Date.parse("2026-11-25T10:00:00.000Z"),
  messages: 6,
  parentSession: null,
  firstUser: "first prompt",
  lastUser: "last prompt",
};

const child: SessionSummary = {
  ...session,
  id: "child-session-id",
  path: "/tmp/project/child-session-id.jsonl",
  parentSession: session.id,
  createdAt: "2026-11-25T10:05:00.000Z",
  updatedAt: Date.parse("2026-11-25T10:05:00.000Z"),
  firstUser: "delegated research prompt",
};

function renderSidebar(overrides: Partial<Parameters<typeof Sidebar>[0]> = {}): string {
  return renderToStaticMarkup(
    <Sidebar
      connected
      connecting={false}
      session={null}
      workspace="/tmp/project"
      busy={false}
      sessions={[session]}
      sessionsLoading={false}
      search=""
      recents={[]}
      displayName="Amar"
      onSearch={() => undefined}
      onResume={() => undefined}
      onSwitchWorkspace={() => undefined}
      onBrowseWorkspace={() => undefined}
      onNewSession={() => undefined}
      onRefreshSessions={() => undefined}
      onRename={() => undefined}
      onExport={() => undefined}
      onDelete={() => undefined}
      onOpenSettings={() => undefined}
      {...overrides}
    />,
  );
}

describe("Sidebar session actions", () => {
  it("renders pin and session menu controls", () => {
    const html = renderSidebar();

    expect(html).toContain('aria-label="Pin 18e7e4771d107fc4-000e"');
    expect(html).toContain(
      'aria-label="Session actions for 18e7e4771d107fc4-000e"',
    );
  });

  it("renders the workspace scope switch", () => {
    const html = renderSidebar();

    expect(html).toContain('aria-label="Session scope"');
    expect(html).toContain(">Here</button>");
    expect(html).toContain(">All</button>");
  });

  it("marks a delegated session whose parent is missing with a subagent badge", () => {
    const html = renderSidebar({ sessions: [child] });

    expect(html).toContain("subagent");
    expect(html).toContain(`Child of ${session.id}`);
  });

  it("nests delegated sessions under their parent until expanded", () => {
    const html = renderSidebar({ sessions: [session, child] });

    expect(html).not.toContain("delegated research prompt");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("1 subagents");
  });

  it("reveals matching delegated sessions while searching", () => {
    const html = renderSidebar({ sessions: [session, child], search: "delegated" });

    expect(html).toContain("delegated research prompt");
    expect(html).toContain('aria-expanded="true"');
  });

  it("expands the parent of the active delegated session", () => {
    const html = renderSidebar({
      sessions: [session, child],
      session: {
        sessionId: child.id,
        cwd: "/tmp/project",
        protocol: 2,
        features: ["plan_mode"],
        resumed: true,
        persisted: true,
      },
    });

    expect(html).toContain("delegated research prompt");
    expect(html).toContain('aria-expanded="true"');
  });

  it("disables resuming while a run is active", () => {
    const html = renderSidebar({ busy: true });

    const resume = /<button[^>]*class="chat-main"[^>]*>/.exec(html);
    expect(resume?.[0]).toContain("disabled");
  });
});
