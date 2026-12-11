import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SessionEntriesResponse, SessionStatsResponse, UsageTotals } from "../../lib/ipc";
import type { Message } from "../../lib/protocol";
import { SessionTreeDialog, UsageDialog } from "./SessionDialogs";

const totals: UsageTotals = {
  input: 1200,
  output: 400,
  cache_read: 50,
  cache_write: 25,
  total_tokens: 1675,
  cost: {
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    total: 12_500_000,
  },
};

const stats: SessionStatsResponse = {
  session: "18e7e4771d107fc4-000e",
  messages: 4,
  entries: 6,
  estimated_tokens: 900,
  context_window: 200_000,
  context_percent: 0.45,
  totals,
  by_kind: { chat: totals, subagent: { ...totals, total_tokens: 10 } },
};

const entries: SessionEntriesResponse = {
  session: "18e7e4771d107fc4-000e",
  parent_session: null,
  leaf: "entry-2",
  leaf_target: "entry-2",
  entries: [],
  tree: [
    {
      id: "entry-1",
      parent_id: null,
      depth: 0,
      on_branch: true,
      kind: "message",
      description: "user: hello",
    },
    {
      id: "entry-2",
      parent_id: "entry-1",
      depth: 1,
      on_branch: true,
      kind: "message",
      description: "assistant: hi",
    },
  ],
};

const turn: Message = {
  role: "assistant",
  content: [{ type: "text", text: "hi" }],
  api: "chat",
  provider: "deepseek",
  model: "deepseek-flash",
  usage: {
    input: 10,
    output: 5,
    cache_read: 0,
    cache_write: 0,
    total_tokens: 15,
    cost: {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      total: 100,
      total_from_provider: false,
    },
  },
  stop_reason: "stop",
  timestamp: 1,
};

describe("session dialogs", () => {
  it("renders the branch tree with switch and fork actions", () => {
    const html = renderToStaticMarkup(
      <SessionTreeDialog
        open
        entries={entries}
        busy={false}
        onClose={() => {}}
        onSwitch={() => {}}
        onFork={() => {}}
      />,
    );
    expect(html).toContain("Session tree");
    expect(html).toContain("Branch here");
    expect(html).toContain("Fork current branch");
    expect(html).toContain("assistant: hi");
  });

  it("renders branch totals, per-kind usage, and turns", () => {
    const html = renderToStaticMarkup(
      <UsageDialog
        open
        stats={stats}
        messages={[turn]}
        sessionId="18e7e4771d107fc4-000e"
        onClose={() => {}}
        onExport={() => {}}
      />,
    );
    expect(html).toContain("Cache read");
    expect(html).toContain("1,675");
    expect(html).toContain("0.0125");
    expect(html).toContain("subagent");
    expect(html).toContain("deepseek-flash");
  });
});
