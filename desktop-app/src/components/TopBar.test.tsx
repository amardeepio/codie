import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ProjectInfo } from "../lib/ipc";
import { TopBar } from "./TopBar";

function render(project: ProjectInfo | null): string {
  return renderToStaticMarkup(
    <TopBar
      workspace="/tmp/project"
      connected
      connecting={false}
      session={null}
      project={project}
      running={false}
      modelLabel="codie"
      appVersion="0.1.0"
      displayName="Amar"
      detailsOpen={false}
      recents={[]}
      panes={{ changes: false, files: false, inspector: false, terminal: false }}
      onSwitchWorkspace={() => undefined}
      onBrowseWorkspace={() => undefined}
      onSwitchBranch={async () => undefined}
      onCreateBranch={async () => undefined}
      onTogglePane={() => undefined}
      onResetPanes={() => undefined}
      onOpenSettings={() => undefined}
      onOpenModelSettings={() => undefined}
      onToggleDetails={() => undefined}
      onOpenPalette={() => undefined}
      canExport
      onExportMarkdown={() => undefined}
      onExportPdf={() => undefined}
    />,
  );
}

describe("TopBar branch picker", () => {
  it("renders the current branch as a menu button", () => {
    const html = render({ branch: "feat/desktop-sessions-tabs", root: "/tmp/project", dirty: true });

    expect(html).toContain("feat/desktop-sessions-tabs");
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain("uncommitted changes");
  });

  it("keeps the picker available on a detached HEAD", () => {
    const html = render({ branch: null, root: "/tmp/project", dirty: false });

    expect(html).toContain("detached");
    expect(html).toContain('aria-haspopup="menu"');
  });

  it("hides the picker outside a git repository", () => {
    const html = render({ branch: null, root: null, dirty: false });

    expect(html).not.toContain("branch-chip");
  });

  it("offers the workspace panes menu", () => {
    const html = render({ branch: "main", root: "/tmp/project", dirty: false });

    expect(html).toContain("Panes");
    expect(html).toContain('aria-haspopup="menu"');
  });

  it("offers the chat export menu", () => {
    const html = render({ branch: "main", root: "/tmp/project", dirty: false });

    expect(html).toContain("Export");
    expect(html).toContain('title="Export this chat"');
  });
});
