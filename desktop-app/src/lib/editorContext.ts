import { redoDepth, undoDepth } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";

export interface EditorMenuAnchor {
  x: number;
  y: number;
  hasSelection: boolean;
  canUndo: boolean;
  canRedo: boolean;
  readOnly: boolean;
}

/**
 * Prepares the editor for a custom context menu: suppresses the native webview
 * menu, moves the cursor to the click when it is outside the selection, and
 * captures the action-enablement flags for the menu.
 */
export function prepareEditorContextMenu(
  view: EditorView,
  event: MouseEvent,
): EditorMenuAnchor {
  event.preventDefault();
  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (pos !== null) {
    const insideSelection = view.state.selection.ranges.some((range) => {
      const from = Math.min(range.from, range.to);
      const to = Math.max(range.from, range.to);
      return !range.empty && pos >= from && pos <= to;
    });
    if (!insideSelection) {
      view.dispatch({ selection: { anchor: pos } });
    }
  }
  view.focus();
  return {
    x: event.clientX,
    y: event.clientY,
    hasSelection: view.state.selection.ranges.some((range) => !range.empty),
    canUndo: undoDepth(view.state) > 0,
    canRedo: redoDepth(view.state) > 0,
    readOnly: !view.state.facet(EditorView.editable),
  };
}

/** Selected text across every selection range, joined by newlines. */
export function selectedText(view: EditorView): string {
  return view.state.selection.ranges
    .filter((range) => !range.empty)
    .map((range) => view.state.sliceDoc(range.from, range.to))
    .join("\n");
}
