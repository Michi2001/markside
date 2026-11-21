import { joinBackward } from '@milkdown/kit/prose/commands';
import { liftListItem } from '@milkdown/kit/prose/schema-list';
import { keymap } from '@milkdown/kit/prose/keymap';
import { Fragment, type Node as ProseNode, type NodeRange } from '@milkdown/kit/prose/model';
import { type Command, type EditorState, NodeSelection, Selection, TextSelection, type Transaction } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { canJoin } from '@milkdown/kit/prose/transform';
import { $prose } from '@milkdown/kit/utils';

function isList(node: ProseNode): boolean {
  return node.type.name === 'bullet_list' || node.type.name === 'ordered_list';
}

// Swaps the selected blocks with their previous / next sibling. Returns the selection shift.
function swapWithSibling(tr: Transaction, range: NodeRange, direction: -1 | 1): number {
  const { parent, startIndex, endIndex } = range;
  const neighbor = parent.child(direction === -1 ? startIndex - 1 : endIndex);
  const moved: ProseNode[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    moved.push(parent.child(i));
  }
  const from = direction === -1 ? range.start - neighbor.nodeSize : range.start;
  const to = direction === -1 ? range.end : range.end + neighbor.nodeSize;
  tr.replaceWith(from, to, Fragment.fromArray(direction === -1 ? [...moved, neighbor] : [neighbor, ...moved]));
  return direction * neighbor.nodeSize;
}

// A list item flattened to one "line": its own content (without sublists) and its indentation depth.
// `tail`: blocks after its sublists, kept there (empty leftover paragraphs are dropped).
type Row = { item: ProseNode; list: ProseNode; own: ProseNode[]; tail: ProseNode[]; depth: number; pos: number };

function flatten(list: ProseNode, listPos: number, depth: number, rows: Row[]): void {
  list.forEach((item, offset) => {
    const pos = listPos + 1 + offset;
    const own: ProseNode[] = [];
    const tail: ProseNode[] = [];
    const subs: [ProseNode, number][] = [];
    item.forEach((child, childOffset) => {
      if (isList(child)) {
        subs.push([child, pos + 1 + childOffset]);
      } else if (!subs.length) {
        own.push(child);
      } else if (child.type.name !== 'paragraph' || child.content.size > 0) {
        tail.push(child);
      }
    });
    rows.push({ item, list, own, tail, depth, pos });
    subs.forEach(([sub, subPos]) => flatten(sub, subPos, depth + 1, rows));
  });
}

// Rebuilds nested lists from rows; each nested list takes type and attrs from its first row.
function build(rows: Row[], start: number, depth: number): [ProseNode, number] {
  const items: ProseNode[] = [];
  let i = start;
  while (i < rows.length && rows[i].depth === depth) {
    const row = rows[i++];
    const children = [...row.own];
    if (i < rows.length && rows[i].depth > depth) {
      const [sublist, next] = build(rows, i, depth + 1);
      children.push(sublist);
      i = next;
    }
    children.push(...row.tail);
    items.push(row.item.type.create(row.item.attrs, children));
  }
  const { list } = rows[start];
  return [list.type.create(list.attrs, items), i];
}

// New row order and depths (indexed by old row) for the selected rows first..last, or null for no change.
type RowEdit = (rows: Row[], first: number, last: number) => { order: number[]; depths: number[] } | null;

// Flattens the outermost list around the selection into rows, applies `edit` and rebuilds the list.
// Returns a position mapping for the selection, or null if nothing changed.
function editListRows(tr: Transaction, state: EditorState, edit: RowEdit): ((p: number) => number) | null {
  const { $from, from, to } = state.selection;
  let rootDepth = 0;
  for (let d = $from.depth; d >= 1; d--) {
    rootDepth = isList($from.node(d)) ? d : rootDepth;
  }
  const rootPos = $from.before(rootDepth);
  const root = $from.node(rootDepth);
  const rows: Row[] = [];
  flatten(root, rootPos, 0, rows);
  // Rows are in document order and own content precedes sublists, so the last row starting before p contains it.
  const rowAt = (p: number): number => rows.findLastIndex((r) => r.pos < p);
  const result = edit(rows, rowAt(from), rowAt(to));
  if (!result) {
    return null;
  }
  const { order, depths } = result;
  const edited = order.map((i) => ({ ...rows[i], depth: depths[i] }));
  // Indentation may only grow by one level per line.
  edited.forEach((row, i) => {
    row.depth = i === 0 ? 0 : Math.min(row.depth, edited[i - 1].depth + 1);
  });

  const [newRoot] = build(edited, 0, 0);
  tr.replaceWith(rootPos, rootPos + root.nodeSize, newRoot);
  const newRows: Row[] = [];
  flatten(newRoot, rootPos, 0, newRows);
  return (p) => {
    const index = rowAt(p);
    return newRows[order.indexOf(index)].pos + (p - rows[index].pos);
  };
}

// Moves only the selected list lines one line up/down, keeping their indentation. Sublists stay in place
// and belong to whichever item ends up above them (like moving lines in VS Code or OneNote).
function moveRows(direction: -1 | 1): RowEdit {
  return (rows, first, last) => {
    if (direction === -1 ? first === 0 : last === rows.length - 1) {
      return null;
    }
    const order = rows.map((_, i) => i);
    const block = order.splice(first, last - first + 1);
    order.splice(first + direction, 0, ...block);
    return { order, depths: rows.map((r) => r.depth) };
  };
}

// Indents / outdents only the selected list lines; their sublists keep their depth.
function shiftRows(delta: -1 | 1): RowEdit {
  return (rows, first, last) => {
    const selected = rows.slice(first, last + 1);
    const blocked =
      delta === 1
        ? first === 0 || rows[first].depth > rows[first - 1].depth
        : selected.some((r) => r.depth === 0);
    if (blocked) {
      return null;
    }
    return {
      order: rows.map((_, i) => i),
      depths: rows.map((r, i) => (i >= first && i <= last ? r.depth + delta : r.depth)),
    };
  };
}

function applySelection(tr: Transaction, state: EditorState, map: (p: number) => number): Transaction {
  const sel = state.selection;
  return tr
    .setSelection(
      sel instanceof NodeSelection
        ? NodeSelection.create(tr.doc, map(sel.from))
        : TextSelection.create(tr.doc, map(sel.anchor), map(sel.head)),
    )
    .scrollIntoView();
}

// Moves the selected list lines / blocks up (-1) or down (+1), like Alt+Up/Down in VS Code.
function moveBlocks(direction: -1 | 1): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    const tr = state.tr;
    let map: ((p: number) => number) | null;
    if ($from.blockRange($to, isList)) {
      map = editListRows(tr, state, moveRows(direction));
    } else {
      const range = $from.blockRange($to);
      if (!range) {
        return false;
      }
      const hasSibling = direction === -1 ? range.startIndex > 0 : range.endIndex < range.parent.childCount;
      const shift = hasSibling ? swapWithSibling(tr, range, direction) : null;
      map = shift === null ? null : (p) => p + shift;
    }
    // Nothing to move to: still swallow the key so the cursor doesn't jump.
    if (map && dispatch) {
      dispatch(applySelection(tr, state, map));
    }
    return true;
  };
}

// Tab / Shift+Tab inside a list only indents / outdents the touched lines. Returns false outside lists.
// Always consumes the key in lists, so Crepe's indent plugin can't insert spaces when indenting isn't possible.
export function indentListItems(view: EditorView, outdent: boolean): boolean {
  if (!view.state.selection.$from.blockRange(view.state.selection.$to, isList)) {
    return false;
  }
  if (!outdent) {
    joinPreviousList(view);
  }
  const { state } = view;
  const tr = state.tr;
  const map = editListRows(tr, state, shiftRows(outdent ? -1 : 1));
  if (map) {
    view.dispatch(applySelection(tr, state, map));
  }
  return true;
}

// Enter in an empty list item: a nested one moves one level out (like Shift+Tab, following lines keep
// their depth), a top-level one leaves the list. ProseMirror's splitListItem only outdents the last item
// of a sublist; with items below it, Enter kept adding empty items or broke the list apart.
export function enterEmptyItem(view: EditorView): boolean {
  const { $from, empty } = view.state.selection;
  const item = $from.node(-1);
  const isEmptyParagraph = (node: ProseNode): boolean => node.type.name === 'paragraph' && node.content.size === 0;
  if (
    !empty ||
    $from.parent.type.name !== 'paragraph' ||
    $from.parent.content.size > 0 ||
    item?.type.name !== 'list_item' ||
    $from.index(-1) !== 0 ||
    // An image-only item has an empty lead paragraph: not empty.
    item.content.content.some((child, i) => i > 0 && !isList(child) && !isEmptyParagraph(child))
  ) {
    return false;
  }
  // Further empty paragraphs (`- text` + blank line + `  <br />` in the file) would travel along with
  // every split, so Enter never left the list: drop them first.
  const itemPos = $from.before(-1);
  const tr = view.state.tr;
  item.forEach((child, offset, i) => {
    if (i > 0 && isEmptyParagraph(child)) {
      const pos = tr.mapping.map(itemPos + 1 + offset);
      tr.delete(pos, pos + child.nodeSize);
    }
  });
  if (tr.docChanged) {
    view.dispatch(tr);
    return enterEmptyItem(view);
  }
  if ($from.depth >= 4 && $from.node(-3).type.name === 'list_item') {
    const { state } = view;
    const tr = state.tr;
    const map = editListRows(tr, state, shiftRows(-1));
    if (map) {
      view.dispatch(applySelection(tr, state, map));
    }
    return true;
  }
  return liftListItem(item.type)(view.state, view.dispatch);
}

// Adjacent lists look like one (Markdown starts a new list when the bullet character changes, e.g.
// `-` then `*`), but the first item of the lower one could never be indented: joins them first.
function joinPreviousList(view: EditorView): void {
  const { $from } = view.state.selection;
  let rootDepth = 0;
  for (let d = $from.depth; d >= 1; d--) {
    rootDepth = isList($from.node(d)) ? d : rootDepth;
  }
  const rootPos = $from.before(rootDepth);
  const before = view.state.doc.resolve(rootPos).nodeBefore;
  if (before?.type === $from.node(rootDepth).type && canJoin(view.state.doc, rootPos)) {
    view.dispatch(view.state.tr.join(rootPos));
  }
}

// Milkdown's Backspace has no joinBackward: below an image (or another atom) it selects the image and
// the next press deletes that, and the empty line stays forever. At the note's start it does nothing.
const deleteEmptyParagraph: Command = (state, dispatch, view) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.depth !== 1 || $from.parent.type.name !== 'paragraph' || $from.parent.content.size > 0) {
    return false;
  }
  const index = $from.index(0);
  if (index > 0) {
    return state.doc.child(index - 1).isAtom && joinBackward(state, dispatch, view);
  }
  if (state.doc.childCount === 1) {
    return false;
  }
  const tr = state.tr.delete(0, $from.after());
  dispatch?.(tr.setSelection(Selection.near(tr.doc.resolve(0))).scrollIntoView());
  return true;
};

export const moveBlocksKeymap = $prose(() =>
  keymap({
    Backspace: deleteEmptyParagraph,
    'Alt-ArrowUp': moveBlocks(-1),
    'Alt-ArrowDown': moveBlocks(1),
  }),
);
