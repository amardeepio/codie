import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { MessageView, type ChatActions } from "./MessageView";
import { WorkingIndicator, type WorkingPhase } from "./WorkingIndicator";
import type { Entry, ToolState } from "./transcript";

type Row =
  | { type: "entry"; entry: Entry }
  | { type: "working"; key: number };

interface TranscriptProps {
  entries: Entry[];
  tools: Record<string, ToolState>;
  dark: boolean;
  workspace: string;
  actions: ChatActions;
  canRetry: boolean;
  showWorking: boolean;
  workingPhase: WorkingPhase;
  empty: ReactNode;
  matchKeys: Set<number>;
  activeMatchKey: number | null;
  focus: { key: number; nonce: number } | null;
  collapseEpoch: number;
  resetKey: string;
}

const BOTTOM_THRESHOLD = 80;

/** Virtualized transcript with sticky-bottom streaming and search jumps. */
export function Transcript({
  entries,
  tools,
  dark,
  workspace,
  actions,
  canRetry,
  showWorking,
  workingPhase,
  empty,
  matchKeys,
  activeMatchKey,
  focus,
  collapseEpoch,
  resetKey,
}: TranscriptProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const rows = useMemo<Row[]>(() => {
    const list: Row[] = entries.map((entry) => ({ type: "entry", entry }));
    if (showWorking) {
      list.push({ type: "working", key: -1 });
    }
    return list;
  }, [entries, showWorking]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 140,
    overscan: 6,
    getItemKey: (index) => {
      const row = rows[index];
      return row?.type === "entry" ? row.entry.key : "working";
    },
  });

  const atBottomRef = useCallback(
    (value: boolean) => {
      stick.current = value;
      setAtBottom((current) => (current === value ? current : value));
    },
    [],
  );

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    atBottomRef(distance < BOTTOM_THRESHOLD);
  }, [atBottomRef]);

  const jumpToLatest = useCallback(() => {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    atBottomRef(true);
    element.scrollTop = element.scrollHeight;
  }, [atBottomRef]);

  // Follow streaming output until the user scrolls away. The virtualizer's
  // total size changes as rows are measured, which covers async Markdown,
  // Shiki highlighting, images, and KaTeX font swaps.
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (stick.current) {
      const element = scrollRef.current;
      if (element) {
        element.scrollTop = element.scrollHeight;
      }
    }
  }, [entries, showWorking, tools, totalSize]);

  // Opening or resuming a session always lands at the newest message.
  useEffect(() => {
    stick.current = true;
    setAtBottom(true);
    virtualizer.scrollToOffset(virtualizer.getTotalSize(), { align: "end" });
  }, [resetKey, virtualizer]);

  // Search jumps scroll the matching entry into view and release sticky mode.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  useEffect(() => {
    if (!focus) {
      return;
    }
    const index = rowsRef.current.findIndex(
      (row) => row.type === "entry" && row.entry.key === focus.key,
    );
    if (index < 0) {
      return;
    }
    stick.current = false;
    setAtBottom(false);
    virtualizer.scrollToIndex(index, { align: "center" });
  }, [focus?.key, focus?.nonce, virtualizer]);

  if (entries.length === 0 && !showWorking) {
    return <div className="transcript transcript-empty">{empty}</div>;
  }

  return (
    <div className="transcript" ref={scrollRef} onScroll={onScroll}>
      <div
        className="transcript-virtual"
        style={{ height: virtualizer.getTotalSize(), position: "relative" }}
      >
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const row = rows[virtualRow.index];
          if (!row) {
            return null;
          }
          const isMatch = row.type === "entry" && matchKeys.has(row.entry.key);
          const isActive = row.type === "entry" && row.entry.key === activeMatchKey;
          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={virtualizer.measureElement}
              className={`virtual-row${isMatch ? " is-search-match" : ""}${isActive ? " is-search-active" : ""}`}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {row.type === "working" ? (
                <WorkingIndicator tools={tools} phase={workingPhase} />
              ) : (
                <MessageView
                  message={row.entry.message}
                  tools={tools}
                  dark={dark}
                  workspace={workspace}
                  actions={actions}
                  canRetry={canRetry}
                  collapseEpoch={collapseEpoch}
                  speechId={row.entry.key}
                />
              )}
            </div>
          );
        })}
      </div>
      {!atBottom ? (
        <button type="button" className="transcript-jump" onClick={jumpToLatest}>
          Jump to latest
        </button>
      ) : null}
    </div>
  );
}
