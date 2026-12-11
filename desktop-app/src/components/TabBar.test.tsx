import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TabBar, type TabItem } from "./TabBar";

const tabs: TabItem[] = [
  { id: "a", workspace: "/tmp/alpha", sessionId: "1234abcd", running: false, pending: 0 },
  { id: "b", workspace: "/tmp/beta", sessionId: null, running: true, pending: 2 },
];

describe("TabBar", () => {
  it("renders one tab per open session and marks the active one", () => {
    const html = renderToStaticMarkup(
      <TabBar tabs={tabs} activeId="a" onSelect={() => {}} onClose={() => {}} onNew={() => {}} />,
    );
    expect(html).toContain("alpha");
    expect(html).toContain("beta");
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("New tab");
    expect(html).toContain("2");
  });
});
