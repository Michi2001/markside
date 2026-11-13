import type { RemarkPlugin } from '@milkdown/kit/transformer';
import type { EditorState } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { Plugin } from '@milkdown/kit/prose/state';
import { $prose } from '@milkdown/kit/utils';
import { defaultHandlers } from 'mdast-util-to-markdown';

// Lines and bullets inside table cells. A GFM cell holds a single line of Markdown, so a line break in
// a cell is saved as `<br>` (the usual convention, also on GitHub and in Obsidian); bullets are plain
// `• ` text at the start of a line.

type MdNode = { type: string; children?: MdNode[]; value?: string };

const BR = /^<br\s*\/?>$/i;
const BULLET = '• ';

// Parse: `<br>` in a cell (an inline html node) becomes a hard break.
function convertBreaks(node: MdNode, inCell: boolean): void {
  node.children?.forEach((child, i) => {
    if (inCell && child.type === 'html' && BR.test(child.value?.trim() ?? '')) {
      node.children![i] = { type: 'break' };
    } else {
      convertBreaks(child, inCell || child.type === 'tableCell');
    }
  });
}

export const remarkTableBreaks: RemarkPlugin = {
  plugin: () => (tree) => convertBreaks(tree as unknown as MdNode, false),
  options: {},
};

// Stringify: a hard break inside a cell is written as `<br>` (the default handler turns it into a space).
export const breakHandler: typeof defaultHandlers.break = (node, parent, state, info) =>
  state.stack.includes('tableCell') ? '<br>' : defaultHandlers.break(node, parent, state, info);

export function inCell(state: EditorState): boolean {
  const { $from, $to } = state.selection;
  const cell = (depth: number) => ['table_cell', 'table_header'].includes($from.node(depth).type.name);
  return $from.depth >= 1 && cell(-1) && $from.sameParent($to);
}

// Enter in a cell inserts a line break (Shift+Enter leaves the table). Milkdown's hard break command
// would turn a second break in a row into a new paragraph, which a cell (exactly one paragraph) can't hold.
export function cellBreak(view: EditorView): boolean {
  if (!inCell(view.state)) {
    return false;
  }
  view.dispatch(view.state.tr.replaceSelectionWith(view.state.schema.nodes.hardbreak.create()).scrollIntoView());
  return true;
}

// The cursor's line in a table cell: from the cell start or the last hard break up to the cursor.
function cellLine(state: EditorState): { start: number; text: string } | undefined {
  const { $from, empty } = state.selection;
  const cell = $from.depth >= 1 ? $from.node(-1).type.name : '';
  if (!empty || (cell !== 'table_cell' && cell !== 'table_header')) {
    return undefined;
  }
  let start = $from.start();
  $from.parent.forEach((child, offset) => {
    if (child.type.name === 'hardbreak' && $from.start() + offset < $from.pos) {
      start = $from.start() + offset + child.nodeSize;
    }
  });
  return { start, text: state.doc.textBetween(start, $from.pos) };
}

// `- ` or `* ` at the start of a line in a cell becomes a bullet.
export const tableBullets = $prose(
  () =>
    new Plugin({
      props: {
        handleTextInput(view, from, to, text) {
          const line = cellLine(view.state);
          if (text !== ' ' || !line || (line.text !== '-' && line.text !== '*')) {
            return false;
          }
          view.dispatch(view.state.tr.insertText(BULLET, line.start, to));
          return true;
        },
      },
    }),
);

// Enter in a bullet line of a cell starts the next bullet; on an empty bullet it ends the bullets
// (the `• ` goes, the line stays).
// Returns false outside bullet lines (Enter then inserts a plain line break, `cellBreak`).
export function cellEnter(view: EditorView): boolean {
  const { state } = view;
  const line = cellLine(state);
  if (!line || !line.text.startsWith(BULLET.trim())) {
    return false;
  }
  if (line.text.trim() === BULLET.trim() && state.selection.$from.pos === state.selection.$from.end()) {
    // Empty last bullet: leave the bullets, the cursor stays at the start of a plain line.
    view.dispatch(state.tr.delete(line.start, state.selection.from));
    return true;
  }
  const tr = state.tr.replaceSelectionWith(state.schema.nodes.hardbreak.create());
  view.dispatch(tr.insertText(BULLET).scrollIntoView());
  return true;
}
