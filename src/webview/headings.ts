import { setBlockType } from '@milkdown/kit/prose/commands';
import type { EditorView } from '@milkdown/kit/prose/view';

// Alt+1..4: turns the selected blocks into headings of `level`; the same level again turns them back into text.
export function setHeading(view: EditorView, level: number): void {
  const { state } = view;
  const { heading, paragraph } = state.schema.nodes;
  const parent = state.selection.$from.parent;
  const toText = parent.type === heading && parent.attrs.level === level;
  const command = toText ? setBlockType(paragraph) : setBlockType(heading, { level });
  command(state, view.dispatch);
}

// Tab/Shift+Tab in a heading: one level deeper/higher (clamped to H1..H6). Returns false outside headings.
export function shiftHeading(view: EditorView, up: boolean): boolean {
  const { $from } = view.state.selection;
  const node = $from.parent;
  if (node.type.name !== 'heading') {
    return false;
  }
  const level = Math.min(6, Math.max(1, node.attrs.level + (up ? -1 : 1)));
  view.dispatch(view.state.tr.setNodeMarkup($from.before(), undefined, { ...node.attrs, level }));
  return true;
}

// Backspace at the start of a heading: with an empty paragraph above it deletes that paragraph (the
// heading moves up a line), otherwise it does nothing. Milkdown's Backspace would downgrade the heading.
export function headingBackspace(view: EditorView): boolean {
  const { $from, empty } = view.state.selection;
  if (!empty || $from.parent.type.name !== 'heading' || $from.parentOffset > 0) {
    return false;
  }
  const above = $from.index(-1) > 0 ? $from.node(-1).child($from.index(-1) - 1) : null;
  if (above?.type.name === 'paragraph' && above.content.size === 0) {
    view.dispatch(view.state.tr.delete($from.before() - above.nodeSize, $from.before()).scrollIntoView());
  }
  return true;
}
