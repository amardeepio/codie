import { Fragment, type ReactNode } from "react";
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels";
import {
  RIGHT_PANE_ORDER,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  fitLayout,
  type PaneId,
  type PaneLayoutState,
  type PaneSizes,
} from "../../lib/layout";

interface WorkspaceLayoutProps {
  /** Unique prefix so nested panel groups keep separate layouts per tab. */
  groupId: string;
  layout: PaneLayoutState;
  onSizes: (group: keyof PaneSizes, sizes: Record<string, number>) => void;
  /** Persisted sidebar width in pixels (clamped by the panel constraints). */
  sidebarWidth: number;
  onSidebarWidth: (width: number) => void;
  sidebar: ReactNode;
  chat: ReactNode;
  panes: Partial<Record<PaneId, ReactNode>>;
}

function rounded(layout: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(layout).map(([id, size]) => [id, Math.round(size * 1000) / 1000]),
  );
}

/**
 * The workspace shell: a resizable sidebar, chat, an optional right-hand stack
 * of panes, and an optional bottom terminal. Panel visibility lives in the
 * persisted layout; sizes are reported back through `onSizes`.
 */
export function WorkspaceLayout({
  groupId,
  layout,
  onSizes,
  sidebarWidth,
  onSidebarWidth,
  sidebar,
  chat,
  panes,
}: WorkspaceLayoutProps) {
  const rightIds = RIGHT_PANE_ORDER.filter(
    (pane) => layout.panes[pane] && Boolean(panes[pane]),
  );
  const rightVisible = rightIds.length > 0;
  const terminalVisible = layout.panes.terminal && Boolean(panes.terminal);
  const sidebarPanel = usePanelRef();

  const horizontal = fitLayout(
    layout.sizes.horizontal,
    rightVisible ? ["chat", "right"] : ["chat"],
  );
  const vertical = fitLayout(
    layout.sizes.vertical,
    terminalVisible ? ["main", "terminal"] : ["main"],
  );
  const right = fitLayout(layout.sizes.right, rightIds);

  return (
    <div className="body">
      <Group
        id={`${groupId}-shell`}
        orientation="horizontal"
        className="workspace-group workspace-shell"
        onLayoutChanged={(_next, meta) => {
          if (!meta.isUserInteraction) {
            return;
          }
          const width = sidebarPanel.current?.getSize().inPixels;
          if (width) {
            onSidebarWidth(Math.round(width));
          }
        }}
      >
        <Panel
          id="sidebar"
          panelRef={sidebarPanel}
          defaultSize={sidebarWidth}
          minSize={SIDEBAR_MIN_WIDTH}
          maxSize={SIDEBAR_MAX_WIDTH}
          className="workspace-pane sidebar-panel"
        >
          {sidebar}
        </Panel>
        <Separator
          className="pane-separator sidebar-separator"
          onDoubleClick={() => {
            sidebarPanel.current?.resize(SIDEBAR_DEFAULT_WIDTH);
            onSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
          }}
          title="Drag to resize the sidebar · double-click to reset"
        />
        <Panel id="content" minSize={480} className="workspace-pane">
          <div className="workspace-main">
            <Group
              key={`vertical-${terminalVisible}`}
              id={`${groupId}-vertical`}
              orientation="vertical"
              className="workspace-group"
              defaultLayout={vertical}
              onLayoutChanged={(next, meta) =>
                onSizes("vertical", rounded(meta.requestedLayout ?? next))
              }
            >
              <Panel id="main" minSize={180} className="workspace-pane" style={{ overflow: "hidden" }}>
                <Group
                  key={`horizontal-${rightVisible}`}
                  id={`${groupId}-horizontal`}
                  orientation="horizontal"
                  className="workspace-group"
                  defaultLayout={horizontal}
                  onLayoutChanged={(next, meta) =>
                    onSizes("horizontal", rounded(meta.requestedLayout ?? next))
                  }
                >
                  <Panel id="chat" minSize={360} className="workspace-pane" style={{ overflow: "hidden" }}>
                    {chat}
                  </Panel>
                  {rightVisible ? <Separator className="pane-separator" /> : null}
                  {rightVisible ? (
                    <Panel id="right" minSize={260} className="workspace-pane" style={{ overflow: "hidden" }}>
                      <Group
                        key={`right-${rightIds.join("-")}`}
                        id={`${groupId}-right`}
                        orientation="vertical"
                        className="workspace-group"
                        defaultLayout={right}
                        onLayoutChanged={(next, meta) =>
                          onSizes("right", rounded(meta.requestedLayout ?? next))
                        }
                      >
                        {rightIds.map((pane, index) => (
                          <Fragment key={pane}>
                            {index > 0 ? <Separator className="pane-separator" /> : null}
                            <Panel id={pane} minSize={150} className="workspace-pane" style={{ overflow: "hidden" }}>
                              {panes[pane]}
                            </Panel>
                          </Fragment>
                        ))}
                      </Group>
                    </Panel>
                  ) : null}
                </Group>
              </Panel>
              {terminalVisible ? <Separator className="pane-separator" /> : null}
              {terminalVisible ? (
                <Panel id="terminal" minSize="120px" className="workspace-pane" style={{ overflow: "hidden" }}>
                  {panes.terminal}
                </Panel>
              ) : null}
            </Group>
          </div>
        </Panel>
      </Group>
    </div>
  );
}
