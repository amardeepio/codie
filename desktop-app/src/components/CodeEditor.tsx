import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  autocompletion,
  completionStatus,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  insertNewline,
  redo,
  undo,
} from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  keymap,
  placeholder as placeholderExtension,
} from "@codemirror/view";
import { listWorkspaceFiles, type WorkspaceFile } from "../lib/ipc";
import { copyText, readClipboardText } from "../lib/clipboard";
import {
  prepareEditorContextMenu,
  selectedText,
  type EditorMenuAnchor,
} from "../lib/editorContext";
import {
  EditorContextMenu,
  type EditorContextMenuState,
} from "./EditorContextMenu";

export interface SlashCommand {
  id: string;
  label: string;
  description: string;
  run: () => void;
}

interface CodeEditorProps {
  value: string;
  placeholder: string;
  disabled: boolean;
  focusSignal: number;
  workspace: string;
  slashCommands?: SlashCommand[];
  onChange: (value: string) => void;
  onSubmit: () => void;
}

let fileCache: { workspace: string; at: number; files: WorkspaceFile[] } | null = null;
let fileRequest: { workspace: string; promise: Promise<WorkspaceFile[]> } | null = null;

async function workspaceFiles(workspace: string): Promise<WorkspaceFile[]> {
  if (!workspace) {
    return [];
  }
  if (
    fileCache &&
    fileCache.workspace === workspace &&
    Date.now() - fileCache.at < 30_000
  ) {
    return fileCache.files;
  }
  if (fileRequest && fileRequest.workspace === workspace) {
    return fileRequest.promise;
  }
  const promise = listWorkspaceFiles(workspace)
    .then((files) => {
      fileCache = { workspace, at: Date.now(), files };
      return files;
    })
    .catch(() => [] as WorkspaceFile[])
    .finally(() => {
      if (fileRequest?.promise === promise) {
        fileRequest = null;
      }
    });
  fileRequest = { workspace, promise };
  return promise;
}

function quotePath(path: string): string {
  if (!/[\s"']/.test(path)) {
    return `@${path}`;
  }
  if (!path.includes('"')) {
    return `@"${path}"`;
  }
  if (!path.includes("'")) {
    return `@'${path}'`;
  }
  return `@${path}`;
}

function mentionSource(workspace: () => string) {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const match = context.matchBefore(/@[^\s@]*$/);
    if (!match) {
      return null;
    }
    // Do not treat an email address or an existing word as a file mention.
    const before = context.state.doc.sliceString(Math.max(0, match.from - 1), match.from);
    if (before && !/[\s([{'"`]/.test(before)) {
      return null;
    }
    const query = match.text.slice(1).toLowerCase();
    const files = await workspaceFiles(workspace());
    const options = files
      .filter((file) => !query || file.path.toLowerCase().includes(query))
      .slice(0, 50)
      .map((file) => ({
        label: file.path,
        detail: file.dir,
        type: "file",
        apply: quotePath(file.path),
      }));
    if (options.length === 0) {
      return null;
    }
    return {
      from: match.from + 1,
      options,
      validFor: /^[^\s@]*$/,
    };
  };
}

function slashSource(commands: () => SlashCommand[]) {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const text = line.text.slice(0, context.pos - line.from);
    const match = /^\/([a-z-]*)$/i.exec(text);
    if (!match) {
      return null;
    }
    const query = match[1].toLowerCase();
    const options = commands()
      .filter((command) => command.id.startsWith(query))
      .map((command) => ({
        label: `/${command.id}`,
        detail: command.label,
        info: command.description,
        type: "keyword",
        apply: (
          view: EditorView,
          _completion: Completion,
          from: number,
          to: number,
        ) => {
          view.dispatch({ changes: { from, to, insert: "" } });
          command.run();
        },
      }));
    if (options.length === 0) {
      return null;
    }
    return {
      from: line.from,
      to: context.pos,
      options,
      validFor: /^\/[a-z-]*$/i,
    };
  };
}

const editorTheme = EditorView.theme({
  "&": {
    backgroundColor: "transparent",
    color: "var(--text)",
    fontSize: "14px",
    lineHeight: "1.55",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "var(--sans)",
    lineHeight: "1.55",
    overflow: "auto",
  },
  ".cm-content": {
    padding: "2px 4px",
    minHeight: "62px",
    caretColor: "var(--accent)",
  },
  ".cm-line": {
    padding: "0",
  },
  ".cm-placeholder": {
    color: "var(--text-faint)",
    fontStyle: "normal",
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--accent-soft)",
  },
  ".cm-cursor": {
    borderLeftColor: "var(--accent)",
  },
  "&.cm-editor": {
    maxHeight: "220px",
  },
});

export function CodeEditor({
  value,
  placeholder,
  disabled,
  focusSignal,
  workspace,
  slashCommands,
  onChange,
  onSubmit,
}: CodeEditorProps) {
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<EditorMenuAnchor | null>(null);
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const disabledRef = useRef(disabled);
  const workspaceRef = useRef(workspace);
  const slashRef = useRef<SlashCommand[]>(slashCommands ?? []);

  const placeholderCompartment = useMemo(() => new Compartment(), []);
  const editableCompartment = useMemo(() => new Compartment(), []);

  onChangeRef.current = onChange;
  onSubmitRef.current = onSubmit;
  disabledRef.current = disabled;
  workspaceRef.current = workspace;
  slashRef.current = slashCommands ?? [];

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

  useEffect(() => {
    if (!container.current) {
      return;
    }

    const state = EditorState.create({
      doc: value,
      extensions: [
        history(),
        drawSelection(),
        markdown(),
        EditorView.lineWrapping,
        editorTheme,
        autocompletion({
          override: [
            mentionSource(() => workspaceRef.current),
            slashSource(() => slashRef.current),
          ],
          activateOnTyping: true,
          maxRenderedOptions: 12,
          closeOnBlur: true,
        }),
        placeholderCompartment.of(placeholderExtension(placeholder)),
        editableCompartment.of(EditorView.editable.of(!disabled)),
        Prec.highest(
          keymap.of([
            {
              key: "Enter",
              run: (target) => {
                if (
                  target.composing ||
                  disabledRef.current ||
                  completionStatus(target.state) === "active"
                ) {
                  return false;
                }
                onSubmitRef.current();
                return true;
              },
            },
            {
              key: "Mod-Enter",
              run: () => {
                if (disabledRef.current) {
                  return false;
                }
                onSubmitRef.current();
                return true;
              },
            },
            { key: "Shift-Enter", run: insertNewline },
          ]),
        ),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
        EditorView.domEventHandlers({
          contextmenu(event, target) {
            setMenuAnchor(prepareEditorContextMenu(target, event));
            return true;
          },
        }),
      ],
    });

    const instance = new EditorView({ state, parent: container.current });
    view.current = instance;
    instance.focus();
    return () => {
      instance.destroy();
      view.current = null;
    };
    // The view is created once; external values flow through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const instance = view.current;
    if (!instance) {
      return;
    }
    if (instance.state.doc.toString() !== value) {
      instance.dispatch({
        changes: { from: 0, to: instance.state.doc.length, insert: value },
        selection: { anchor: value.length },
      });
    }
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({
      effects: placeholderCompartment.reconfigure(placeholderExtension(placeholder)),
    });
  }, [placeholder, placeholderCompartment]);

  useEffect(() => {
    view.current?.dispatch({
      effects: editableCompartment.reconfigure(EditorView.editable.of(!disabled)),
    });
  }, [disabled, editableCompartment]);

  useEffect(() => {
    if (focusSignal === 0) {
      return;
    }
    const instance = view.current;
    if (instance) {
      instance.focus();
      instance.dispatch({ selection: { anchor: instance.state.doc.length } });
    }
  }, [focusSignal]);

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
            id: "submit",
            label: "Submit",
            icon: "arrow-up",
            shortcut: "⌘↵",
            separatorBefore: true,
            disabled: menuAnchor.readOnly,
            run: () => {
              const instance = view.current;
              if (instance) {
                instance.focus();
                onSubmitRef.current();
              }
            },
          },
        ],
      }
    : null;

  return (
    <>
      <div className="editor-host" ref={container} />
      <EditorContextMenu menu={menu} onClose={closeMenu} />
    </>
  );
}
