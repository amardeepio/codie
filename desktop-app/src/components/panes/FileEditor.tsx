import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completeAnyWord,
  completionKeymap,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json, jsonParseLinter } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { yaml } from "@codemirror/lang-yaml";
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { linter } from "@codemirror/lint";
import {
  gotoLine,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
} from "@codemirror/search";
import {
  Compartment,
  EditorState,
  Prec,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  WidgetType,
  crosshairCursor,
  drawSelection,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  type DecorationSet,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { EditorSelection } from "../../lib/editorPrompts";
import type { IndentInfo } from "../../lib/editorText";
import type { LineChange, LineChangeMarker } from "../../lib/lineDiff";
import { copyText, readClipboardText } from "../../lib/clipboard";
import {
  prepareEditorContextMenu,
  selectedText,
  type EditorMenuAnchor,
} from "../../lib/editorContext";
import {
  EditorContextMenu,
  type EditorContextMenuState,
} from "../EditorContextMenu";

const codeHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: "#c792ea" },
  { tag: [tags.string, tags.special(tags.string)], color: "#a5d6a7" },
  { tag: [tags.number, tags.bool, tags.null], color: "#f0b37e" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "#6f7d8c", fontStyle: "italic" },
  {
    tag: [tags.function(tags.variableName), tags.definition(tags.variableName)],
    color: "#82aaff",
  },
  { tag: tags.typeName, color: "#ffcb6b" },
  { tag: [tags.propertyName, tags.attributeName], color: "#8bd5ca" },
  { tag: tags.tagName, color: "#f07178" },
  { tag: tags.operator, color: "#89ddff" },
  { tag: tags.meta, color: "#b0bec5" },
  { tag: tags.heading, color: "#82aaff", fontWeight: "600" },
  { tag: tags.link, color: "#5c9cf5", textDecoration: "underline" },
]);

const editorTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      backgroundColor: "transparent",
      color: "var(--shell-text)",
      fontSize: "12.5px",
    },
    "&.cm-focused": {
      outline: "none",
    },
    ".cm-scroller": {
      fontFamily: "var(--mono)",
      lineHeight: "1.55",
      overflow: "auto",
    },
    ".cm-content": {
      padding: "8px 0 24px",
      caretColor: "var(--accent)",
    },
    ".cm-gutters": {
      backgroundColor: "var(--shell-panel)",
      border: "none",
      borderRight: "1px solid var(--shell-border)",
      color: "var(--shell-faint)",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      padding: "0 8px 0 12px",
    },
    ".cm-foldGutter .cm-gutterElement": {
      padding: "0 4px",
      color: "var(--shell-faint)",
      cursor: "pointer",
    },
    ".cm-foldGutter .cm-gutterElement:hover": {
      color: "var(--shell-text)",
    },
    ".cm-foldPlaceholder": {
      padding: "0 4px",
      border: "1px solid var(--shell-border)",
      borderRadius: "4px",
      backgroundColor: "var(--shell-raised)",
      color: "var(--shell-muted)",
    },
    ".cm-change-gutter": {
      width: "3px",
    },
    ".cm-change-gutter .cm-gutterElement": {
      display: "flex",
      alignItems: "stretch",
      padding: "0",
    },
    ".cm-change-marker": {
      width: "3px",
      height: "100%",
      minHeight: "1.2em",
    },
    ".cm-change-marker.is-added": {
      backgroundColor: "var(--success)",
    },
    ".cm-change-marker.is-modified": {
      backgroundColor: "var(--accent)",
    },
    ".cm-change-marker.is-deleted": {
      backgroundColor: "var(--danger)",
    },
    ".cm-review-gutter": {
      width: "9px",
    },
    ".cm-review-gutter .cm-gutterElement": {
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "0",
    },
    ".cm-review-marker": {
      width: "6px",
      height: "6px",
      borderRadius: "50%",
      backgroundColor: "var(--accent)",
    },
    ".cm-review-comment": {
      padding: "4px 10px",
      borderLeft: "3px solid var(--accent)",
      backgroundColor: "var(--accent-soft)",
      color: "var(--shell-muted)",
      fontFamily: "var(--sans)",
      fontSize: "11px",
      whiteSpace: "pre-wrap",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(255, 255, 255, 0.035)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "transparent",
      color: "var(--shell-muted)",
    },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
      backgroundColor: "var(--accent-soft)",
    },
    ".cm-cursor": {
      borderLeftColor: "var(--accent)",
    },
    ".cm-matchingBracket": {
      backgroundColor: "var(--accent-soft)",
      color: "var(--shell-text)",
    },
    ".cm-selectionMatch": {
      backgroundColor: "var(--accent-soft)",
    },
    ".cm-specialChar": {
      color: "var(--danger)",
    },
    ".cm-tooltip": {
      border: "1px solid var(--shell-border)",
      borderRadius: "6px",
      backgroundColor: "var(--shell-raised)",
      color: "var(--shell-text)",
      boxShadow: "0 8px 24px rgba(0, 0, 0, 0.35)",
    },
    ".cm-tooltip-lint": {
      padding: "4px 8px",
      fontFamily: "var(--sans)",
      fontSize: "11px",
    },
    ".cm-tooltip-autocomplete": {
      border: "1px solid var(--shell-border)",
      borderRadius: "6px",
      backgroundColor: "var(--shell-raised)",
      boxShadow: "0 8px 24px rgba(0, 0, 0, 0.35)",
    },
    ".cm-tooltip-autocomplete ul li[aria-selected]": {
      backgroundColor: "var(--accent-soft)",
      color: "var(--shell-text)",
    },
    ".cm-tooltip-autocomplete .cm-completionMatchedText": {
      color: "var(--accent)",
      fontWeight: "600",
      textDecoration: "none",
    },
    ".cm-tooltip-autocomplete .cm-completionDetail": {
      color: "var(--shell-faint)",
      fontStyle: "normal",
    },
    ".cm-lintRange-error": {
      textDecoration: "underline wavy var(--danger)",
    },
    ".cm-diagnostic-error": {
      borderLeft: "3px solid var(--danger)",
    },
    ".cm-search": {
      backgroundColor: "var(--shell-raised)",
      borderBottom: "1px solid var(--shell-border)",
      color: "var(--shell-text)",
      fontFamily: "var(--sans)",
      fontSize: "11px",
      padding: "5px 8px",
    },
    ".cm-search input, .cm-search button": {
      border: "1px solid var(--shell-border)",
      borderRadius: "5px",
      background: "var(--shell-panel)",
      color: "var(--shell-text)",
      fontSize: "11px",
    },
    ".cm-search button": {
      padding: "2px 7px",
    },
    ".cm-search label": {
      color: "var(--shell-muted)",
    },
    ".cm-search .cm-button": {
      backgroundImage: "none",
    },
    ".cm-panels": {
      backgroundColor: "transparent",
    },
  },
  { dark: true },
);

function languageFor(path: string): Extension[] {
  const name = path.split("/").pop()?.toLowerCase() ?? "";
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  switch (extension) {
    case "js":
    case "mjs":
    case "cjs":
      return [javascript()];
    case "jsx":
      return [javascript({ jsx: true })];
    case "ts":
      return [javascript({ typescript: true })];
    case "tsx":
      return [javascript({ typescript: true, jsx: true })];
    case "rs":
      return [rust()];
    case "json":
      return [json(), jsonLinter()];
    case "jsonc":
      return [json()];
    case "css":
    case "scss":
    case "less":
      return [css()];
    case "html":
    case "htm":
    case "vue":
    case "svelte":
      return [html()];
    case "py":
      return [python()];
    case "md":
    case "mdx":
      return [markdown()];
    case "yaml":
    case "yml":
      return [yaml()];
    case "toml":
      return [StreamLanguage.define(toml)];
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
      return [StreamLanguage.define(shell)];
    case "dockerfile":
      return [StreamLanguage.define(dockerFile)];
    default:
      return name === "dockerfile" ? [StreamLanguage.define(dockerFile)] : [];
  }
}

/** JSON diagnostics, skipped for very large documents to avoid parsing lag. */
function jsonLinter(): Extension {
  const source = jsonParseLinter();
  return linter((view) =>
    view.state.doc.length > 500_000 ? [] : source(view),
  );
}

function indentationExtensions(indent: IndentInfo): Extension {
  return [
    indentUnit.of(indent.tabs ? "\t" : " ".repeat(Math.max(1, indent.width))),
    EditorState.tabSize.of(Math.max(1, indent.width)),
  ];
}

function wrappingExtension(wordWrap: boolean): Extension {
  return wordWrap ? EditorView.lineWrapping : [];
}

const CHANGE_TITLES: Record<LineChange, string> = {
  added: "Added line",
  modified: "Changed line",
  deleted: "Lines removed here",
};

const setChangeMarkers = StateEffect.define<LineChangeMarker[]>();

class ChangeMarker extends GutterMarker {
  constructor(private readonly kind: LineChange) {
    super();
  }

  eq(other: ChangeMarker): boolean {
    return other.kind === this.kind;
  }

  toDOM(): HTMLElement {
    const element = document.createElement("div");
    element.className = `cm-change-marker is-${this.kind}`;
    element.title = CHANGE_TITLES[this.kind];
    return element;
  }
}

const changeField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, transaction) {
    const mapped = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setChangeMarkers)) {
        continue;
      }
      const builder = new RangeSetBuilder<GutterMarker>();
      const total = transaction.state.doc.lines;
      let previous = 0;
      for (const marker of effect.value) {
        const line = Math.min(Math.max(1, marker.line), total);
        if (line <= previous) {
          continue;
        }
        previous = line;
        const from = transaction.state.doc.line(line).from;
        builder.add(from, from, new ChangeMarker(marker.kind));
      }
      return builder.finish();
    }
    return mapped;
  },
});

const changeGutter = gutter({
  class: "cm-change-gutter",
  markers: (view) => view.state.field(changeField),
});

export interface EditorReviewComment {
  line: number;
  text: string;
}

const setReviewComments = StateEffect.define<EditorReviewComment[]>();

class ReviewMarker extends GutterMarker {
  constructor(private readonly text: string) {
    super();
  }

  eq(other: ReviewMarker): boolean {
    return other.text === this.text;
  }

  toDOM(): HTMLElement {
    const element = document.createElement("div");
    element.className = "cm-review-marker";
    element.title = this.text;
    return element;
  }
}

class ReviewWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  eq(other: ReviewWidget): boolean {
    return other.text === this.text;
  }

  toDOM(): HTMLElement {
    const element = document.createElement("div");
    element.className = "cm-review-comment";
    element.textContent = this.text;
    return element;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function groupReviewComments(
  comments: EditorReviewComment[],
  totalLines: number,
): EditorReviewComment[] {
  const grouped = new Map<number, string[]>();
  for (const comment of comments) {
    const line = Math.min(Math.max(1, comment.line), totalLines);
    const list = grouped.get(line) ?? [];
    list.push(comment.text);
    grouped.set(line, list);
  }
  return [...grouped.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([line, texts]) => ({ line, text: texts.join("\n") }));
}

const reviewMarkerField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, transaction) {
    const mapped = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setReviewComments)) {
        continue;
      }
      const builder = new RangeSetBuilder<GutterMarker>();
      for (const comment of groupReviewComments(
        effect.value,
        transaction.state.doc.lines,
      )) {
        const from = transaction.state.doc.line(comment.line).from;
        builder.add(from, from, new ReviewMarker(comment.text));
      }
      return builder.finish();
    }
    return mapped;
  },
});

const reviewWidgetField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    const mapped = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setReviewComments)) {
        continue;
      }
      const builder = new RangeSetBuilder<Decoration>();
      for (const comment of groupReviewComments(
        effect.value,
        transaction.state.doc.lines,
      )) {
        const to = transaction.state.doc.line(comment.line).to;
        builder.add(
          to,
          to,
          Decoration.widget({
            widget: new ReviewWidget(comment.text),
            side: 1,
            block: true,
          }),
        );
      }
      return builder.finish();
    }
    return mapped;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const reviewGutter = gutter({
  class: "cm-review-gutter",
  markers: (view) => view.state.field(reviewMarkerField),
});

interface FileEditorProps {
  path: string;
  value: string;
  indent: IndentInfo;
  wordWrap: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  onToggleWrap: () => void;
  onCursor?: (line: number, column: number) => void;
  onSelectionChange?: (selection: EditorSelection) => void;
  onAsk?: () => void;
  onHistoryChange?: (canUndo: boolean, canRedo: boolean) => void;
  historySignal?: { action: "undo" | "redo"; nonce: number } | null;
  /** Per-line change markers for the gutter, compared with HEAD or disk. */
  changeMarkers?: LineChangeMarker[];
  /** Review comments anchored to lines of this file. */
  reviewComments?: EditorReviewComment[];
  /** Jump to a line (used when clicking a diff line). */
  gotoSignal?: { line: number; nonce: number } | null;
  /** A tab that was closed and confirmed, so its cached state must be dropped. */
  discard?: { path: string; nonce: number } | null;
}

/**
 * Full-height CodeMirror view for one workspace file. Editor states are cached
 * per path so switching tabs keeps undo history, selection, and scroll.
 */
export function FileEditor({
  path,
  value,
  indent,
  wordWrap,
  onChange,
  onSave,
  onToggleWrap,
  onCursor,
  onSelectionChange,
  onAsk,
  onHistoryChange,
  historySignal,
  changeMarkers,
  reviewComments,
  gotoSignal,
  discard,
}: FileEditorProps) {
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<EditorMenuAnchor | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onCursorRef = useRef(onCursor);
  const onHistoryChangeRef = useRef(onHistoryChange);
  const onToggleWrapRef = useRef(onToggleWrap);
  const onSelectionRef = useRef(onSelectionChange);
  const onAskRef = useRef(onAsk);
  const markersRef = useRef<LineChangeMarker[]>([]);
  const reviewRef = useRef<EditorReviewComment[]>([]);
  const indentRef = useRef(indent);
  const wordWrapRef = useRef(wordWrap);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onCursorRef.current = onCursor;
  onHistoryChangeRef.current = onHistoryChange;
  onToggleWrapRef.current = onToggleWrap;
  onSelectionRef.current = onSelectionChange;
  onAskRef.current = onAsk;
  markersRef.current = changeMarkers ?? [];
  reviewRef.current = reviewComments ?? [];
  indentRef.current = indent;
  wordWrapRef.current = wordWrap;

  const states = useRef(new Map<string, EditorState>());
  const scrolls = useRef(new Map<string, number>());
  const activePath = useRef(path);
  const wrapCompartment = useMemo(() => new Compartment(), []);
  const indentCompartment = useMemo(() => new Compartment(), []);

  const reportCursor = useCallback((instance: EditorView) => {
    const head = instance.state.selection.main.head;
    const line = instance.state.doc.lineAt(head);
    onCursorRef.current?.(line.number, head - line.from + 1);
  }, []);

  const reportHistory = useCallback((instance: EditorView) => {
    onHistoryChangeRef.current?.(
      undoDepth(instance.state) > 0,
      redoDepth(instance.state) > 0,
    );
  }, []);

  const reportSelection = useCallback((instance: EditorView) => {
    const main = instance.state.selection.main;
    const text = main.empty ? "" : instance.state.sliceDoc(main.from, main.to);
    onSelectionRef.current?.({
      startLine: instance.state.doc.lineAt(main.from).number,
      endLine: instance.state.doc.lineAt(main.to).number,
      text,
    });
  }, []);

  const copySelection = useCallback(async () => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    const text = selectedText(instance);
    if (!text) {
      return;
    }
    await copyText(text);
    instance.focus();
  }, []);

  const cutSelection = useCallback(async () => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    const text = selectedText(instance);
    if (!text) {
      return;
    }
    await copyText(text);
    instance.dispatch(instance.state.replaceSelection(""));
    instance.focus();
  }, []);

  const pasteSelection = useCallback(async () => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    const text = await readClipboardText();
    if (!text) {
      return;
    }
    instance.dispatch(instance.state.replaceSelection(text));
    instance.focus();
  }, []);

  const selectAll = useCallback(() => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    instance.dispatch({
      selection: { anchor: 0, head: instance.state.doc.length },
    });
    instance.focus();
  }, []);

  const buildExtensions = useCallback(
    (target: string): Extension[] => [
      lineNumbers(),
      changeField,
      changeGutter,
      reviewMarkerField,
      reviewGutter,
      reviewWidgetField,
      foldGutter(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      history(),
      drawSelection(),
      highlightSpecialChars(),
      rectangularSelection(),
      crosshairCursor(),
      bracketMatching(),
      closeBrackets(),
      indentOnInput(),
      syntaxHighlighting(codeHighlight),
      highlightSelectionMatches({ minSelectionLength: 2 }),
      autocompletion({ override: [completeAnyWord], activateOnTyping: true }),
      ...languageFor(target),
      indentCompartment.of(indentationExtensions(indentRef.current)),
      wrapCompartment.of(wrappingExtension(wordWrapRef.current)),
      search({ top: true }),
      editorTheme,
      Prec.highest(
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
        ]),
      ),
      keymap.of([
        ...searchKeymap,
        ...foldKeymap,
        ...completionKeymap,
        { key: "Mod-l", run: gotoLine },
        {
          key: "Mod-Enter",
          run: () => {
            onAskRef.current?.();
            return true;
          },
        },
        {
          key: "Alt-z",
          run: () => {
            onToggleWrapRef.current();
            return true;
          },
        },
        {
          // Option+Z produces a character on macOS, so match the physical key.
          any: (_view, event) => {
            if (
              event.altKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.shiftKey &&
              event.code === "KeyZ"
            ) {
              event.preventDefault();
              onToggleWrapRef.current();
              return true;
            }
            return false;
          },
        },
        { key: "Mod-z", run: undo },
        { key: "Mod-Shift-z", run: redo },
        { key: "Mod-y", run: redo },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...historyKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onChangeRef.current(update.state.doc.toString());
          reportHistory(update.view);
        }
        if (update.docChanged || update.selectionSet) {
          const head = update.state.selection.main.head;
          const line = update.state.doc.lineAt(head);
          onCursorRef.current?.(line.number, head - line.from + 1);
          reportSelection(update.view);
        }
      }),
      EditorView.domEventHandlers({
        contextmenu(event, target) {
          setMenuAnchor(prepareEditorContextMenu(target, event));
          return true;
        },
      }),
    ],
    [indentCompartment, reportHistory, reportSelection, wrapCompartment],
  );

  useEffect(() => {
    if (!container.current) {
      return;
    }
    const state = EditorState.create({ doc: value, extensions: buildExtensions(path) });
    const instance = new EditorView({ state, parent: container.current });
    view.current = instance;
    instance.scrollDOM.scrollTop = scrolls.current.get(path) ?? 0;
    reportCursor(instance);
    reportHistory(instance);
    reportSelection(instance);
    return () => {
      states.current.set(activePath.current, instance.state);
      scrolls.current.set(activePath.current, instance.scrollDOM.scrollTop);
      instance.destroy();
      view.current = null;
    };
    // The view is created once; path changes swap states below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildExtensions, reportCursor, reportHistory, reportSelection]);

  useEffect(() => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    const previous = activePath.current;
    if (previous === path) {
      return;
    }
    states.current.set(previous, instance.state);
    scrolls.current.set(previous, instance.scrollDOM.scrollTop);
    const next =
      states.current.get(path) ??
      EditorState.create({ doc: value, extensions: buildExtensions(path) });
    instance.setState(next);
    // Cached states may pre-date the current wrap/indent settings.
    instance.dispatch({
      effects: [
        wrapCompartment.reconfigure(wrappingExtension(wordWrapRef.current)),
        indentCompartment.reconfigure(indentationExtensions(indentRef.current)),
        setChangeMarkers.of(markersRef.current),
        setReviewComments.of(reviewRef.current),
      ],
    });
    instance.scrollDOM.scrollTop = scrolls.current.get(path) ?? 0;
    activePath.current = path;
    reportCursor(instance);
    reportHistory(instance);
    reportSelection(instance);
    // `value` is the initial document only when the state is first created.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    path,
    buildExtensions,
    reportCursor,
    reportHistory,
    reportSelection,
    wrapCompartment,
    indentCompartment,
  ]);

  useEffect(() => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    if (instance.state.doc.toString() !== value) {
      instance.dispatch({
        changes: { from: 0, to: instance.state.doc.length, insert: value },
        selection: { anchor: Math.min(instance.state.selection.main.anchor, value.length) },
        // External reloads should not become an undo step.
        annotations: Transaction.addToHistory.of(false),
      });
    }
  }, [value]);

  useEffect(() => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    instance.dispatch({
      effects: wrapCompartment.reconfigure(wrappingExtension(wordWrap)),
    });
  }, [wordWrap, wrapCompartment]);

  useEffect(() => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    instance.dispatch({
      effects: indentCompartment.reconfigure(indentationExtensions(indent)),
    });
  }, [indent, indentCompartment]);

  useEffect(() => {
    const instance = view.current;
    if (!instance || !historySignal) {
      return;
    }
    instance.focus();
    if (historySignal.action === "undo") {
      undo(instance);
    } else {
      redo(instance);
    }
  }, [historySignal]);

  useEffect(() => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    instance.dispatch({ effects: setChangeMarkers.of(changeMarkers ?? []) });
  }, [changeMarkers]);

  useEffect(() => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    instance.dispatch({ effects: setReviewComments.of(reviewComments ?? []) });
  }, [reviewComments]);

  useEffect(() => {
    const instance = view.current;
    if (!instance || !gotoSignal) {
      return;
    }
    const lineNumber = Math.min(Math.max(1, gotoSignal.line), instance.state.doc.lines);
    const line = instance.state.doc.line(lineNumber);
    instance.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
    instance.focus();
  }, [gotoSignal]);

  useEffect(() => {
    if (!discard) {
      return;
    }
    states.current.delete(discard.path);
    scrolls.current.delete(discard.path);
  }, [discard]);

  const closeMenu = useCallback(() => setMenuAnchor(null), []);
  const menu: EditorContextMenuState | null = menuAnchor
    ? {
        x: menuAnchor.x,
        y: menuAnchor.y,
        items: [
          {
            id: "cut",
            label: "Cut",
            icon: "cut",
            shortcut: "⌘X",
            disabled: !menuAnchor.hasSelection || menuAnchor.readOnly,
            run: cutSelection,
          },
          {
            id: "copy",
            label: "Copy",
            icon: "copy",
            shortcut: "⌘C",
            disabled: !menuAnchor.hasSelection,
            run: copySelection,
          },
          {
            id: "paste",
            label: "Paste",
            icon: "paste",
            shortcut: "⌘V",
            disabled: menuAnchor.readOnly,
            run: pasteSelection,
          },
          {
            id: "select-all",
            label: "Select All",
            icon: "select-all",
            shortcut: "⌘A",
            run: selectAll,
          },
          {
            id: "undo",
            label: "Undo",
            icon: "undo",
            shortcut: "⌘Z",
            separatorBefore: true,
            disabled: !menuAnchor.canUndo || menuAnchor.readOnly,
            run: () => {
              const instance = view.current;
              if (instance) {
                instance.focus();
                undo(instance);
              }
            },
          },
          {
            id: "redo",
            label: "Redo",
            icon: "redo",
            shortcut: "⇧⌘Z",
            disabled: !menuAnchor.canRedo || menuAnchor.readOnly,
            run: () => {
              const instance = view.current;
              if (instance) {
                instance.focus();
                redo(instance);
              }
            },
          },
          {
            id: "find",
            label: "Find",
            icon: "search",
            shortcut: "⌘F",
            separatorBefore: true,
            run: () => {
              const instance = view.current;
              if (instance) {
                instance.focus();
                openSearchPanel(instance);
              }
            },
          },
          {
            id: "goto-line",
            label: "Go to Line…",
            icon: "terminal",
            shortcut: "⌘L",
            run: () => {
              const instance = view.current;
              if (instance) {
                instance.focus();
                gotoLine(instance);
              }
            },
          },
          {
            id: "ask",
            label: "Ask Codie",
            icon: "spark",
            shortcut: "⌘↵",
            separatorBefore: true,
            disabled: !onAsk,
            run: () => onAskRef.current?.(),
          },
        ],
      }
    : null;

  return (
    <>
      <div className="file-editor" ref={container} />
      <EditorContextMenu menu={menu} onClose={closeMenu} />
    </>
  );
}
