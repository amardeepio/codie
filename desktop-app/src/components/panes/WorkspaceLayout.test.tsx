import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { defaultPaneLayout } from "../../lib/layout";
import { WorkspaceLayout } from "./WorkspaceLayout";

describe("WorkspaceLayout", () => {
  it("renders the sidebar, chat, and only the enabled panes", () => {
    const layout = defaultPaneLayout();
    layout.panes.files = true;
    layout.panes.changes = false;
    layout.panes.terminal = false;

    const html = renderToStaticMarkup(
      <WorkspaceLayout
        groupId="test"
        layout={layout}
        onSizes={() => undefined}
        sidebarWidth={240}
        onSidebarWidth={() => undefined}
        sidebar={<nav>sessions</nav>}
        chat={<div>transcript</div>}
        panes={{
          changes: <div>changes pane</div>,
          files: <div>files pane</div>,
          inspector: <div>inspector pane</div>,
          terminal: <div>terminal pane</div>,
        }}
      />,
    );

    expect(html).toContain("sessions");
    expect(html).toContain("transcript");
    expect(html).toContain("files pane");
    expect(html).toContain("inspector pane");
    expect(html).not.toContain("changes pane");
    expect(html).not.toContain("terminal pane");
  });

  it("drops a pane whose feature content is absent", () => {
    const layout = defaultPaneLayout();
    layout.panes.files = true;

    const html = renderToStaticMarkup(
      <WorkspaceLayout
        groupId="test"
        layout={layout}
        onSizes={() => undefined}
        sidebarWidth={240}
        onSidebarWidth={() => undefined}
        sidebar={<nav>sessions</nav>}
        chat={<div>transcript</div>}
        panes={{ inspector: <div>inspector pane</div> }}
      />,
    );

    expect(html).not.toContain("files pane");
    expect(html).toContain("inspector pane");
  });
});
