import { Crepe } from '@milkdown/crepe';
import katex from 'katex';
import '@milkdown/crepe/theme/common/style.css';
import { imageBlockSchema } from '@milkdown/kit/component/image-block';
import { commandsCtx, editorViewCtx, parserCtx, remarkPluginsCtx, remarkStringifyOptionsCtx } from '@milkdown/kit/core';
import { clearTextInCurrentBlockCommand, inlineCodeSchema } from '@milkdown/kit/preset/commonmark';
import { createTable, exitTable, extendListItemSchemaForTask } from '@milkdown/kit/preset/gfm';
import { toggleMark } from '@milkdown/kit/prose/commands';
import type { Mark } from '@milkdown/kit/prose/model';
import { type EditorState, NodeSelection, Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view';
import { $prose, callCommand, insert } from '@milkdown/kit/utils';
import { AI_MARK } from '../sidecar';
import { brokenLinks } from './brokenLinks';
import { type Drawing, drawingFile, drawingPng, imageDrawing, isDrawing, isDrawingOpen, loadDrawing, openDrawingEditor } from './drawing';
import { headingBackspace, setHeading, shiftHeading } from './headings';
import { dim } from './dim';
import { highlight } from './highlight';
import { drawRemotely, type FileLink, host, post, readClipboard, resolveLinks, resolveUrl, saveFile, uploadImage } from './host';
import { htmlBlock, remarkHtmlBlocks } from './htmlBlock';
import { createImageBlockView, extendImageBlockSchema, remarkHtmlImages } from './imageView';
import { enterEmptyItem, indentListItems, moveBlocksKeymap } from './moveBlocks';
import { exitTableInList, insertListImage, listImages, listItemHandler, remarkListImages } from './listImages';
import { PAIRS, autoPair } from './autoPair';
import { evaluateLatex, formatResult } from './calc';
import { renderMermaid } from './mermaid';
import { insertBlock, insertPlot, plot, plotAtCursor, remarkPlots } from './plot';
import { installTexHighlight, refreshTexHighlight, setTexError } from './texHighlight';
import { breakHandler, cellBreak, cellEnter, inCell, remarkTableBreaks, tableBullets } from './tableLines';
import './style.css';

// A Crepe editor for one piece of Markdown: the whole note in the Markdown editor, one annotation in
// the PDF view. Formatting shortcuts act on the editor that was focused last.

// Pasted text that may be a file path: one line ending in a file extension (plus a `#L12` fragment),
// a file URI or no URI at all. The extension checks whether the file exists.
const FILE_PATH = /^(?!(?!file:)[a-z][a-z0-9+.-]+:)[^\n<>"|*?]*[^\s/.]\.[a-z0-9]{1,10}(#[\w=,.;&-]*)?$/i;

export type NoteEditor = {
  crepe: Crepe;
  root: HTMLElement;
  view(): EditorView;
  // Replaces the content without reporting it back as a change.
  setMarkdown(text: string): void;
};

let active: NoteEditor | undefined;

// OneNote-style bullets: one shape per nesting level (`.mdlive-b1`..`.mdlive-b9`, picked in style.css),
// `ring` marks a collapsed item.
const BULLET_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">
  <circle class="ring" cx="12" cy="12" r="7.5" />
  <rect class="mdlive-b1" x="8.5" y="11.25" width="6" height="1.5" />
  <circle class="mdlive-b2" cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="1.2" />
  <rect class="mdlive-b3" x="9.75" y="9.75" width="4.5" height="4.5" />
  <rect class="mdlive-b4" x="8.9" y="8.9" width="6.2" height="6.2" fill="none" stroke="currentColor" stroke-width="1.2" />
  <path class="mdlive-b5" d="M12 7.6 16.4 12 12 16.4 7.6 12Z" />
  <path class="mdlive-b6" d="M12 8 16 12 12 16 8 12Z" fill="none" stroke="currentColor" stroke-width="1.2" />
  <path class="mdlive-b7" d="M9.5 8 15.5 12 9.5 16Z" />
  <rect class="mdlive-b8" x="6.5" y="11.25" width="11" height="1.5" />
  <path class="mdlive-b9" d="M12 9 15 12 12 15 9 12Z" />
</svg>`;

// Annotations accepted from Claude start with AI_MARK; they are shown in Claude's color (a bullet
// with its sub-bullets).
const aiAnnotations = $prose(
  () =>
    new Plugin({
      props: {
        decorations: (state) => {
          const decorations: Decoration[] = [];
          state.doc.descendants((node, pos) => {
            const paragraph = node.type.name === 'list_item' ? node.firstChild : node;
            if (['list_item', 'paragraph'].includes(node.type.name) && paragraph?.type.name === 'paragraph' && paragraph.textContent.startsWith(AI_MARK)) {
              decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: 'mdlive-ai' }));
              return false;
            }
            return !node.isTextblock;
          });
          return DecorationSet.create(state.doc, decorations);
        },
      },
    }),
);

export function getActiveEditor(): NoteEditor | undefined {
  return active;
}

export function setActiveEditor(editor: NoteEditor | undefined): void {
  active = editor;
}

const PEN_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l1-4L16 5l3 3L8 19z"/><path d="M14 7l3 3"/></svg>';

const PLOT_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4v16h16"/><path d="M6 16c3-9 6-9 8-4s4 4 6-3"/></svg>';

function imageFiles(data: DataTransfer | null): File[] {
  return Array.from(data?.files ?? []).filter((f) => f.type.startsWith('image/'));
}

async function insertImages(editor: NoteEditor, files: File[]): Promise<void> {
  for (const file of files) {
    const path = await uploadImage(file);
    if (!insertListImage(editor.view(), path)) {
      editor.crepe.editor.action(insert(`![](${path})`));
    }
  }
}

async function drawLocally(drawing: Drawing): Promise<string | null> {
  const result = await openDrawingEditor(drawing);
  return result && saveFile(drawingFile(result));
}

// Opens the drawing surface for a new drawing (inserted at the cursor), an existing one or an image
// to draw on (src + getPos; `width` = displayed width, `nodeWidth` = width attr). Every save writes
// a new file, so undo keeps working; unlinked files are cleaned up on close.
export async function editDrawing(
  editor: NoteEditor,
  src?: string,
  getPos?: () => number | undefined,
  width?: number,
  nodeWidth?: number,
): Promise<void> {
  const drawing: Drawing = !src
    ? { strokes: [] }
    : isDrawing(src)
      ? await loadDrawing(resolveUrl(src))
      : await imageDrawing(resolveUrl(src), width!, nodeWidth!);
  const path = host.drawingDevice === 'mac' ? await drawLocally(drawing) : await drawRemotely(drawing, src);
  if (!path) {
    editor.view().focus();
    return;
  }
  // Resized while drawing: that size wins over a width set in the note.
  const resized = drawing.image && isDrawing(path) && (await loadDrawing(resolveUrl(path))).image?.width !== drawing.image.width;
  const pos = getPos?.();
  if (pos === undefined) {
    if (!insertListImage(editor.view(), path)) {
      editor.crepe.editor.action(insert(`![](${path})`));
    }
  } else {
    const view = editor.view();
    const tr = view.state.tr.setNodeAttribute(pos, 'src', path);
    // Image → drawing: the image keeps its scale inside it, so the drawing is shown at its own size.
    // Drawing → plain image (all strokes erased): the image gets its original width back.
    if (!isDrawing(path)) {
      tr.setNodeAttribute(pos, 'width', drawing.image!.nodeWidth ?? 0);
    } else if (!isDrawing(src!) || resized) {
      tr.setNodeAttribute(pos, 'width', 0);
    }
    view.dispatch(tr);
  }
  editor.view().focus();
}

export async function createNoteEditor(
  root: HTMLElement,
  text: string,
  onChange: (markdown: string) => void,
  configure?: (crepe: Crepe) => void,
  placeholder?: string,
): Promise<NoteEditor> {
  const crepe = new Crepe({
    root,
    defaultValue: text,
    featureConfigs: {
      [Crepe.Feature.Placeholder]: placeholder ? { text: placeholder, mode: 'doc' } : {},
      [Crepe.Feature.ImageBlock]: { onUpload: uploadImage, proxyDomURL: resolveUrl },
      [Crepe.Feature.ListItem]: { bulletIcon: BULLET_ICON },
      // Diagrams show only the preview until "Edit" is clicked (also LaTeX blocks).
      [Crepe.Feature.CodeMirror]: { renderPreview: renderMermaid, previewOnlyByDefault: true },
      [Crepe.Feature.BlockEdit]: {
        buildMenu: (builder) => {
          // Like Alt+T: in a list item the table goes into the item, and the cursor into its first cell.
          builder.getGroup('advanced').group.items.find((item) => item.key === 'table')!.onRun = (ctx) => {
            ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key);
            insertBlock(ctx.get(editorViewCtx), createTable(ctx, 3, 3), true);
          };
          builder.getGroup('advanced').addItem('handwriting', {
            label: 'Handwriting',
            icon: PEN_ICON,
            onRun: (ctx) => {
              ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key);
              editDrawing(editor);
            },
          });
          builder.getGroup('advanced').addItem('plot', {
            label: 'Plot',
            icon: PLOT_ICON,
            onRun: (ctx) => {
              ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key);
              insertPlot(ctx.get(editorViewCtx), '');
            },
          });
        },
      },
    },
  });
  // Markdown last exchanged with the extension; listener updates equal to it are not reported.
  let lastSynced = '';
  const editor: NoteEditor = {
    crepe,
    root,
    view: () => crepe.editor.action((ctx) => ctx.get(editorViewCtx)),
    // Replaces only the changed middle, so the cursor stays and undo reverts just that part.
    setMarkdown: (markdown) => {
      crepe.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const next = ctx.get(parserCtx)(markdown);
        const old = view.state.doc;
        const start = old.content.findDiffStart(next.content);
        if (start === null) {
          return;
        }
        let { a: endOld, b: endNew } = old.content.findDiffEnd(next.content)!;
        const overlap = start - Math.min(endOld, endNew);
        if (overlap > 0) {
          endOld += overlap;
          endNew += overlap;
        }
        view.dispatch(view.state.tr.replace(start, endOld, next.slice(start, endNew)));
      });
      lastSynced = crepe.getMarkdown();
    },
  };
  crepe.editor.config((ctx) => {
    ctx.update(remarkStringifyOptionsCtx, (prev) => ({ ...prev, bullet: '-' as const, handlers: { ...prev.handlers, listItem: listItemHandler, break: breakHandler } }));
    ctx.update(remarkPluginsCtx, (prev) => [...prev, remarkHtmlImages, remarkListImages, remarkHtmlBlocks, remarkTableBreaks, remarkPlots]);
    ctx.update(imageBlockSchema.key, extendImageBlockSchema);
    // Milkdown creates new list items as loose (`spread: true`), so an item that gets a sublist was
    // saved with a blank line before it. Parsed items keep the spread of their Markdown. The active
    // `list_item` is GFM's task list version, a schema with its own key (commonmark's key has no effect).
    ctx.update(extendListItemSchemaForTask.key, (prev) => (c) => {
      const base = prev(c);
      return { ...base, attrs: { ...base.attrs, spread: { default: false, validate: 'boolean' } } };
    });
  });
  crepe.on((listener) => {
    listener.markdownUpdated((_ctx, markdown) => {
      if (markdown === lastSynced) {
        return;
      }
      lastSynced = markdown;
      onChange(markdown);
    });
  });
  crepe.editor.use(moveBlocksKeymap).use(listImages).use(highlight).use(dim).use(htmlBlock).use(plot).use(aiAnnotations).use(brokenLinks).use(codeMode).use(formatMode).use(formulaFocus).use(tableBullets);
  configure?.(crepe);
  await crepe.create();
  const view = editor.view();
  const crepeImageView = view.props.nodeViews!['image-block'];
  view.setProps({
    nodeViews: {
      ...view.props.nodeViews,
      'image-block': createImageBlockView(crepeImageView, resolveUrl, (...args) => editDrawing(editor, ...args)),
    },
  });
  lastSynced = crepe.getMarkdown();
  livePreview(editor);

  root.addEventListener('focusin', () => (active = editor));
  // A bracket typed right after a dead key (`^{`) is closed once the composition has been applied.
  root.addEventListener('compositionend', (e) => {
    const open = e.data.slice(-1);
    if (PAIRS[open] && (e.target as Element).closest?.('.milkdown-latex-inline-edit .ProseMirror, .mdlive-plot-input')) {
      setTimeout(() => {
        document.execCommand('delete');
        if (!autoPair(open)) {
          document.execCommand('insertText', false, open);
        }
      });
    }
  });
  // Crepe's formula tooltip stays open as long as the formula is selected: Escape, Enter, an arrow key
  // at the input's edge or a click outside it closes it, keeping what was typed.
  root.addEventListener(
    'keydown',
    (e) => {
      // A key finishing a dead key (`^` on German keyboards) is part of a composition: its character
      // arrives with `compositionend` and can't be prevented here (see below). Keys taken by Crepe's
      // slash menu (Enter picks an item) are prevented already.
      if (e.isComposing || e.defaultPrevented || inPlot(e)) {
        return;
      }
      const input = (e.target as Element).closest?.('.milkdown-latex-inline-edit .ProseMirror');
      const plain = !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
      const caret = input && plain ? caretOffset(input) : undefined;
      const exit =
        e.key === 'Escape' || (input && plain && e.key === 'Enter')
          ? 'after'
          : caret === 0 && e.key === 'ArrowLeft'
            ? 'before'
            : caret === input?.textContent?.length && e.key === 'ArrowRight'
              ? 'after'
              : undefined;
      const empty = input && !input.textContent;
      if (input && !e.metaKey && !e.ctrlKey && e.key === '$') {
        // `$$` stays text, so Crepe's input rule still turns `$$ ` into a math block.
        if (empty) {
          formulaToText(editor.view(), '$$');
        } else {
          closeFormula(editor, true);
        }
        e.preventDefault();
        e.stopPropagation();
      } else if (empty && plain && (e.key === ' ' || e.key === 'Backspace')) {
        // A literal `$` after all (prices): a space or Backspace right after opening the formula.
        formulaToText(editor.view(), e.key === ' ' ? '$ ' : '$');
        e.preventDefault();
        e.stopPropagation();
      } else if (input && !e.metaKey && !e.ctrlKey && (autoPair(e.key) || (e.key === '=' && autoCalc(input)))) {
        e.preventDefault();
        e.stopPropagation();
      } else if (!input && e.key === '$' && !e.metaKey && !e.ctrlKey && (calcOnClose(editor.view()) || openFormula(editor.view()))) {
        e.preventDefault();
        e.stopPropagation();
      } else if (exit && closeFormula(editor, true, exit === 'before')) {
        e.preventDefault();
        e.stopPropagation();
      } else if (!input && plain && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && selectFormula(editor.view(), e.key === 'ArrowRight')) {
        e.preventDefault();
        e.stopPropagation();
      } else if (!input && e.key === 'Enter' && e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && inCell(editor.view().state)) {
        // In a table Shift+Enter leaves it (Enter starts a new line in the cell); in a list item into a new item.
        e.preventDefault();
        e.stopPropagation();
        if (!exitTableInList(editor.view())) {
          editor.crepe.editor.action(callCommand(exitTable.key));
        }
      } else if (!input && plain && e.key === 'Backspace' && headingBackspace(editor.view())) {
        e.preventDefault();
        e.stopPropagation();
      } else if (
        !input &&
        plain &&
        e.key === 'Enter' &&
        (focusFormulaInput(editor.view(), false) ||
          cellEnter(editor.view()) ||
          cellBreak(editor.view()) ||
          enterEmptyItem(editor.view()))
      ) {
        // Enter on a formula selected with the arrow keys opens it for editing.
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
  document.addEventListener(
    'pointerdown',
    (e) => {
      const target = e.target as Element;
      if (!target.closest?.('.milkdown-latex-inline-edit') && !target.closest?.('.ProseMirror-selectednode')) {
        closeFormula(editor, false);
      }
    },
    true,
  );
  root.addEventListener(
    'paste',
    (e) => {
      if (inPlot(e)) {
        return;
      }
      const files = imageFiles(e.clipboardData);
      if (files.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        insertImages(editor, files);
        return;
      }
      // A copied file path ("Copy Relative Path") becomes a link; text that turns out not to be a
      // file is pasted as plain text.
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (FILE_PATH.test(text.trim()) && !(e.target as Element).closest?.('.cm-editor')) {
        e.preventDefault();
        e.stopPropagation();
        resolveLinks([text.trim()]).then(([link]) => (link ? insertLinks(editor.view(), [link]) : editor.view().pasteText(text)));
      }
    },
    true,
  );
  root.addEventListener(
    'drop',
    (e) => {
      const files = imageFiles(e.dataTransfer);
      // Files dragged from VS Code's Explorer (with Shift) arrive as a URI list.
      const uris = (e.dataTransfer?.getData('text/uri-list') ?? '').split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
      if (files.length === 0 && uris.length === 0) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const view = editor.view();
      const pos = view.posAtCoords({ left: e.clientX, top: e.clientY });
      if (pos) {
        view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos.pos))));
      }
      if (files.length > 0) {
        insertImages(editor, files);
      } else {
        resolveLinks(uris).then((links) => insertLinks(view, links.filter((link) => link !== null)));
      }
    },
    true,
  );
  return editor;
}

// Keys and pastes in a plot's inputs (source, slider values) are plain text editing.
function inPlot(e: Event): boolean {
  return !!(e.target as Element).closest?.('.mdlive-plot');
}

// Inserts links titled after their files, separated by spaces; a selection becomes the (single) link's text.
function insertLinks(view: EditorView, links: FileLink[]): void {
  const { schema, selection } = view.state;
  const tr = view.state.tr;
  if (links.length === 1 && !selection.empty) {
    tr.addMark(selection.from, selection.to, schema.marks.link.create({ href: links[0].href }));
  } else if (links.length > 0) {
    const nodes = links.flatMap((link, i) => [
      ...(i > 0 ? [schema.text(' ')] : []),
      schema.text(link.title, [schema.marks.link.create({ href: link.href })]),
    ]);
    tr.replaceWith(selection.from, selection.to, nodes).removeStoredMark(schema.marks.link);
  }
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

// Moves the cursor behind (or before) a selected inline formula, which hides its tooltip, and stores
// the tooltip's text; an emptied formula is deleted. Returns false if no formula is selected.
function closeFormula(editor: NoteEditor, focus: boolean, before = false): boolean {
  const view = editor.view();
  const { selection } = view.state;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'math_inline') {
    return false;
  }
  const input = editor.root.querySelector('.milkdown-latex-inline-edit[data-show="true"] .ProseMirror');
  const value = input ? (input.textContent ?? '') : selection.node.attrs.value;
  const tr = view.state.tr;
  if (!value.trim()) {
    tr.delete(selection.from, selection.to);
  } else if (value !== selection.node.attrs.value) {
    tr.setNodeAttribute(selection.from, 'value', value);
  }
  const pos = before || !value.trim() ? selection.from : selection.to;
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, pos)));
  if (focus) {
    view.focus();
  }
  return true;
}

// `=` typed at the end of a formula input whose last part (after the previous `=`/`\approx`) is plain
// arithmetic appends the result. Returns true if handled.
function autoCalc(input: Element): boolean {
  const text = input.textContent ?? '';
  if (caretOffset(input) !== text.length) {
    return false;
  }
  const value = evaluateLatex(text.split(/=|\\approx/).pop()!);
  if (value === undefined) {
    return false;
  }
  document.execCommand('insertText', false, `${/\s$/.test(text) ? '' : ' '}${formatResult(value)}`);
  return true;
}

// The closing `$` of `$5+5=` creates the formula with the result (`5+5 = 10`) instead of Crepe's
// input rule. Returns true if handled.
function calcOnClose(view: EditorView): boolean {
  const { selection, schema } = view.state;
  const { $from } = selection;
  if (!selection.empty || $from.parent.type.spec.code || !schema.nodes.math_inline) {
    return false;
  }
  const match = /\$([^$]+?)\s*=\s*$/.exec($from.parent.textBetween(0, $from.parentOffset, undefined, '￼'));
  const value = match && evaluateLatex(match[1].split(/=|\\approx/).pop()!);
  if (value === undefined || value === null) {
    return false;
  }
  const formula = `${match![1]} ${formatResult(value)}`;
  const tr = view.state.tr.replaceWith(selection.from - match![0].length, selection.from, schema.nodes.math_inline.create({ value: formula }));
  view.dispatch(tr.scrollIntoView());
  return true;
}

// Renders the formula input's text into the selected formula while typing. Crepe stores the input
// only on closing, and storing it earlier would rebuild the input and lose the caret. ProseMirror
// ignores DOM changes inside leaf nodes, so the formula's own DOM can be rewritten; an incomplete
// formula keeps the last one that parsed. Closing the formula renders it from the stored value again.
// KaTeX's error shows below the input after a pause in typing, so half-typed commands don't flash.
const TEX_ERROR_DELAY_MS = 700;

function livePreview(editor: NoteEditor): void {
  const tooltip = editor.root.querySelector('.milkdown-latex-inline-edit');
  if (!tooltip) {
    console.warn('Markside: formula tooltip not found, no live preview');
    return;
  }
  installTexHighlight();
  const message = document.createElement('div');
  message.className = 'mdlive-tex-error';
  tooltip.append(message);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const showError = (e: katex.ParseError | undefined) => {
    // Any change hides the error until the next pause.
    clearTimeout(timer);
    if (message.textContent) {
      message.textContent = '';
    }
    setTexError(undefined);
    if (!e) {
      return;
    }
    timer = setTimeout(() => {
      message.textContent = e.rawMessage;
      setTexError(typeof e.position === 'number' ? { from: e.position, to: e.position + (e.length ?? 0) } : undefined);
    }, TEX_ERROR_DELAY_MS);
  };
  new MutationObserver((mutations) => {
    if (mutations.every((m) => message.contains(m.target))) {
      return;
    }
    // ProseMirror may replace the input's text nodes, which empties the highlights' ranges.
    refreshTexHighlight();
    const input = tooltip.querySelector('.ProseMirror');
    const view = editor.view();
    const { selection } = view.state;
    if (!input || !(selection instanceof NodeSelection) || selection.node.type.name !== 'math_inline') {
      showError(undefined);
      return;
    }
    const dom = view.nodeDOM(selection.from);
    if (!(dom instanceof HTMLElement)) {
      return;
    }
    try {
      dom.innerHTML = katex.renderToString(input.textContent ?? '', { throwOnError: true });
      showError(undefined);
    } catch (e) {
      if (!(e instanceof katex.ParseError)) {
        throw e;
      }
      showError(e);
    }
  }).observe(tooltip, { subtree: true, childList: true, characterData: true, attributeFilter: ['data-show'] });
}

// `$` in the text opens an empty inline formula and its input right away, so brackets and `=` work
// from the first character; the next `$` closes it again. Stays a plain `$` after a letter, digit or
// backslash, inside code and when the paragraph already has an unclosed `$` (closed by Crepe's input
// rule as before). Returns true if handled.
function openFormula(view: EditorView): boolean {
  const { selection, schema } = view.state;
  const { $from } = selection;
  if (!selection.empty || $from.parent.type.spec.code || !schema.nodes.math_inline || $from.marks().some((m) => m.type.spec.code)) {
    return false;
  }
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '￼');
  if (/[\p{L}\p{N}\\]$/u.test(before) || (before.match(/\$/g)?.length ?? 0) % 2 === 1) {
    return false;
  }
  // Crepe's tooltip can't show an empty formula (it builds its input with `schema.text(value)`, which
  // rejects ''), so it starts as a space that is deleted from the input once it has the focus.
  const tr = view.state.tr.replaceSelectionWith(schema.nodes.math_inline.create({ value: ' ' }), false);
  view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, selection.from)).scrollIntoView());
  return focusFormulaInput(view, false, true);
}

// Replaces the selected (empty) formula by plain text and puts the cursor behind it.
function formulaToText(view: EditorView, text: string): void {
  const { from, to } = view.state.selection;
  const tr = view.state.tr.replaceWith(from, to, view.state.schema.text(text));
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, from + text.length)));
  view.focus();
}

// Characters before the caret inside `el`, or undefined if the selection is not a caret in it.
function caretOffset(el: Element): number | undefined {
  const sel = window.getSelection();
  if (!sel?.isCollapsed || !sel.focusNode || !el.contains(sel.focusNode)) {
    return undefined;
  }
  const range = document.createRange();
  range.setStart(el, 0);
  range.setEnd(sel.focusNode, sel.focusOffset);
  return range.toString().length;
}

// An arrow key next to an inline formula selects it. Crepe's virtual cursor would otherwise step over
// a formula to the right as if it were a character.
function selectFormula(view: EditorView, forward: boolean): boolean {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty || selection.$head.textOffset > 0) {
    return false;
  }
  const node = forward ? selection.$head.nodeAfter : selection.$head.nodeBefore;
  if (node?.type.name !== 'math_inline') {
    return false;
  }
  const pos = forward ? selection.head : selection.head - node.nodeSize;
  view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
  return true;
}

// Moves the focus into Crepe's input of the selected formula, the caret at its start or end (or
// empties it with `clear`). Returns false if no formula is selected.
function focusFormulaInput(view: EditorView, atStart: boolean, clear = false): boolean {
  const { selection } = view.state;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'math_inline') {
    return false;
  }
  // The tooltip renders its input after the current update (Vue, a microtask); focus it as early as
  // possible so keys typed right away land in it, else retry on the next frame.
  const focus = (retry: boolean) => {
    const input = view.dom.parentElement?.querySelector<HTMLElement>('.milkdown-latex-inline-edit[data-show="true"] .ProseMirror');
    if (!view.state.selection.eq(selection)) {
      return;
    }
    if (!input) {
      if (retry) {
        requestAnimationFrame(() => focus(false));
      }
      return;
    }
    input.focus();
    const range = document.createRange();
    range.selectNodeContents(input);
    range.collapse(atStart);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    if (clear) {
      range.selectNodeContents(input);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      document.execCommand('delete');
    }
  };
  queueMicrotask(() => focus(true));
  return true;
}

// A formula selected by a click is edited right away (one selected with the arrow keys only on Enter).
let clicked = false;
const formulaFocus = $prose(
  () =>
    new Plugin({
      props: {
        handleDOMEvents: {
          mousedown: () => {
            clicked = true;
            return false;
          },
          keydown: () => {
            clicked = false;
            return false;
          },
        },
      },
      view: () => ({
        update: (view, prev) => {
          if (clicked && !prev.selection.eq(view.state.selection)) {
            focusFormulaInput(view, false);
          }
        },
      }),
    }),
);

// The whole text of the list items the selection touches (Alt+Shift formatting, Alt+K without
// selection). Returns null outside lists.
export function listItemRange(state: EditorState): { from: number; to: number } | null {
  const { $from, $to } = state.selection;
  const inItem = ($pos: typeof $from) => $pos.parent.isTextblock && $pos.depth > 1 && $pos.node(-1).type.name === 'list_item';
  if (!inItem($from) || !inItem($to)) {
    return null;
  }
  return { from: $from.start(), to: $to.end() };
}

// An image asked about with Alt+K: its link in the note and, for a drawing, the drawing as PNG (base64).
export type ClaudeImage = { src: string; png?: string };

// Images in the selection (a clicked image is selected as a node); drawings rendered as PNG for Claude.
export function selectedImages(state: EditorState): Promise<ClaudeImage[]> {
  const srcs: string[] = [];
  state.doc.nodesBetween(state.selection.from, state.selection.to, (node) => {
    if ((node.type.name === 'image-block' || node.type.name === 'image') && node.attrs.src) {
      srcs.push(node.attrs.src);
    }
  });
  return Promise.all(srcs.map(async (src) => (isDrawing(src) ? { src, png: await drawingPng(resolveUrl(src)) } : { src })));
}

// Sends the selected plain text of the active editor (and the images in it) to the extension (Alt+K → Claude);
// `propose` (Alt+Shift+K) lets Claude suggest changes. A selection in a suggestion card, or the card
// under the pointer, asks about that suggestion.
export async function sendSelection(propose = false): Promise<void> {
  const selection = window.getSelection();
  const selected = selection && !selection.isCollapsed ? selection.anchorNode?.parentElement?.closest<HTMLElement>('.mdlive-suggestion, .mdlive-sugg-row') : null;
  const suggestion = selected ?? document.querySelector<HTMLElement>('[data-suggestion]:hover');
  if (suggestion) {
    post({ type: 'selection', text: selected ? selection!.toString() : '', propose, suggestion: suggestion.dataset.suggestion });
    return;
  }
  if (!active) {
    post({ type: 'selection', text: '' });
    return;
  }
  const { state } = active.view();
  const { from, to } = listItemRange(state) ?? state.selection;
  post({ type: 'selection', text: state.doc.textBetween(from, to, '\n', ' '), images: await selectedImages(state), propose });
}

// Alt+<key> formatting commands (Crepe/Milkdown command names).
const FORMAT_COMMANDS: Record<string, string> = {
  KeyB: 'ToggleStrong',
  KeyI: 'ToggleEmphasis',
  KeyS: 'ToggleStrikeThrough',
  KeyC: 'ToggleInlineCode',
  KeyM: 'ToggleLatex',
  KeyG: 'ToggleDim',
};

// Alt+<key> highlight colors (see HIGHLIGHT_COLORS in highlight.ts).
export const HIGHLIGHT_KEYS: Record<string, string> = {
  KeyQ: 'red',
  KeyW: 'yellow',
  KeyH: 'yellow',
  KeyE: 'green',
  KeyR: 'blue',
};

// Alt+X removes highlights (any color).
export const REMOVE_HIGHLIGHT_KEY = 'KeyX';

// Alt+<key> heading levels; no 5 and 6, on German Macs Alt+5/6 type [ and ]. The key left of 1 (^ on German Macs, clears formatting) reports
// IntlBackslash or Backquote depending on the keyboard, so both are accepted.
const CLEAR_KEYS = ['Backquote', 'IntlBackslash'];
const HEADING_KEYS: Record<string, number> = {
  Digit1: 1,
  Digit2: 2,
  Digit3: 3,
  Digit4: 4,
};

// Alt+C with only a cursor: the code mark is not inclusive (typing at the end of a code span leaves
// it), so the stored mark would only cover the first typed character. While this mode is on, the mark
// is stored again after every edit that ends in code; Alt+C again or moving the cursor ends it.
const codeModeKey = new PluginKey<boolean>('mdlive-code-mode');
const codeMode = $prose(
  () =>
    new Plugin<boolean>({
      key: codeModeKey,
      state: {
        init: () => false,
        apply: (tr, on, _old, state) => {
          const meta = tr.getMeta(codeModeKey) as boolean | undefined;
          if (meta !== undefined) {
            return meta;
          }
          if (!on || (tr.selectionSet && !tr.docChanged)) {
            return false;
          }
          const $cursor = (state.selection as TextSelection).$cursor;
          return !tr.docChanged || !!$cursor?.nodeBefore?.marks.some((mark) => mark.type.name === 'inlineCode');
        },
      },
      appendTransaction: (_trs, _old, state) => {
        const $cursor = (state.selection as TextSelection).$cursor;
        const code = state.schema.marks.inlineCode;
        if (!codeModeKey.getState(state) || !$cursor || !code) {
          return null;
        }
        const marks = state.storedMarks ?? $cursor.marks();
        return code.isInSet(marks) ? null : state.tr.setStoredMarks(code.create().addToSet(marks));
      },
    }),
);

// Formats toggled with only a cursor (stored marks) are invisible until something is typed: while the
// marks for the next text differ from those of the character before the cursor, a badge at the cursor
// lists them (switched off ones struck through). While the next text gets any format, the caret is
// colored (code in its own color).
const MODE_LABELS: Record<string, string> = { strong: 'B', emphasis: 'I', strike_through: 'S', inlineCode: '</>', dim: 'A' };
const formatMode = $prose(
  () =>
    new Plugin({
      props: {
        // The caret shows the formats the next typed text gets, all the time (not only before typing).
        attributes: (state): Record<string, string> => {
          const $cursor = (state.selection as TextSelection).$cursor;
          const names = $cursor ? (state.storedMarks ?? $cursor.marks()).map((mark) => mark.type.name).filter((name) => name !== 'link') : [];
          return names.length ? { 'data-format': names.join(' ') } : {};
        },
        decorations: (state) => {
          const changes = modeChanges(state);
          if (!changes) {
            return null;
          }
          const key = changes.map(({ mark, on }) => `${on ? '+' : '-'}${mark.type.name}:${mark.attrs.color ?? ''}`).join(' ');
          const badge = () => {
            const wrap = document.createElement('span');
            wrap.className = 'mdlive-mode';
            wrap.contentEditable = 'false';
            const inner = wrap.appendChild(document.createElement('span'));
            for (const { mark, on } of changes) {
              const item = inner.appendChild(document.createElement('span'));
              item.className = `mdlive-mode-${mark.type.name}${on ? '' : ' off'}`;
              if (mark.type.name === 'highlight') {
                item.dataset.color = mark.attrs.color as string;
                if (!['yellow', 'red', 'green', 'blue'].includes(mark.attrs.color as string)) {
                  item.style.background = mark.attrs.color as string;
                }
              } else {
                item.textContent = MODE_LABELS[mark.type.name] ?? mark.type.name;
              }
            }
            return wrap;
          };
          return DecorationSet.create(state.doc, [Decoration.widget(state.selection.from, badge, { side: 1, key, ignoreSelection: true })]);
        },
      },
    }),
);

// Key of a plugin keeping italic at the cursor all the time (the explanations in the PDF view): there
// italic is no mode worth a badge, and the badge appearing on mousedown broke drag-selecting text.
export const ownItalicKey = new PluginKey('ownItalic');

function modeChanges(state: EditorState): { mark: Mark; on: boolean }[] | null {
  const $cursor = (state.selection as TextSelection).$cursor;
  if (!$cursor || !state.storedMarks) {
    return null;
  }
  const ownItalic = !!ownItalicKey.get(state);
  const shown = (mark: Mark) => mark.type.name !== 'link' && !(ownItalic && mark.type.name === 'emphasis');
  const next = state.storedMarks.filter(shown);
  const before = ($cursor.nodeBefore?.marks ?? []).filter(shown);
  const changes = [
    ...next.filter((mark) => !mark.isInSet(before)).map((mark) => ({ mark, on: true })),
    ...before.filter((mark) => !mark.isInSet(next) && !next.some((m) => m.type === mark.type)).map((mark) => ({ mark, on: false })),
  ];
  return changes.length ? changes : null;
}

// Runs a formatting command on the selection; with only a cursor it toggles the format for what is
// typed next (stored marks). `wholeItem` (Alt+Shift) applies it to the whole text of the touched list
// items instead, then restores the cursor.
export function runFormatCommand(editor: NoteEditor, command: string, payload?: unknown, wholeItem = false): void {
  const view = editor.view();
  const item = wholeItem && command !== 'ToggleLatex' ? listItemRange(view.state) : null;
  const range = item && item.from < item.to ? item : null;
  const { anchor, head } = view.state.selection;
  if (range) {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)));
  }
  if (command === 'ToggleInlineCode' && view.state.selection.empty) {
    // Milkdown's ToggleInlineCode does nothing without a selection.
    editor.crepe.editor.action((ctx) => {
      const code = inlineCodeSchema.type(ctx);
      // The mode switches in the same transaction, or `codeMode` would store the removed mark again.
      toggleMark(code)(view.state, (tr) => view.dispatch(tr.setMeta(codeModeKey, !!code.isInSet(tr.storedMarks ?? []))));
    });
  } else {
    editor.crepe.editor.action(callCommand(command, payload));
  }
  if (range) {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor, head)));
  }
  view.focus();
}

// Alt+^: removes all formatting (marks except links, headings become text) from the selection; with
// only a cursor from the whole list item or block.
function clearFormatting(view: EditorView): void {
  const { state } = view;
  const { selection } = state;
  const { from, to } = selection.empty ? (listItemRange(state) ?? { from: selection.$from.start(), to: selection.$from.end() }) : selection;
  const tr = state.tr;
  for (const mark of Object.values(state.schema.marks)) {
    if (mark.name !== 'link') {
      tr.removeMark(from, to, mark);
    }
  }
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === 'heading') {
      tr.setNodeMarkup(pos, state.schema.nodes.paragraph);
    }
  });
  view.dispatch(tr.setStoredMarks([]));
}

// Web links, mail links and anchors stay with VS Code's own click handler.
const EXTERNAL_OR_ANCHOR = /^([a-z][a-z0-9+.-]*:|\/\/|#)/i;

// Handled on the window (not as a ProseMirror keymap) so Alt+M also works while the formula tooltip
// has focus. `ignore` skips keys meant for other parts of the page.
// Alt+K mirrors the Claude Code shortcut for "Insert @-Mention Reference"; with Shift Claude may suggest changes.
export function installShortcuts(ignore: (e: KeyboardEvent) => boolean): void {
  // A relative link (another note, code with `#L12`) opens in VS Code; VS Code's own click handler
  // would open the webview's resource URL in the browser.
  window.addEventListener(
    'click',
    (e) => {
      const href = (e.target as Element).closest?.('.milkdown a[href]')?.getAttribute('href');
      if (href && !EXTERNAL_OR_ANCHOR.test(href)) {
        e.preventDefault();
        e.stopPropagation();
        post({ type: 'openFile', path: href });
      }
    },
    true,
  );
  // A relative link's tooltip shows its target's path from the workspace folder (links only store the
  // path relative to the note).
  window.addEventListener('mouseover', (e) => {
    const link = (e.target as Element).closest?.<HTMLAnchorElement>('.milkdown a[href]');
    const href = link?.getAttribute('href');
    if (link && href && !EXTERNAL_OR_ANCHOR.test(href)) {
      const url = resolveUrl(href.split('#')[0]);
      const inWorkspace = host.workspaceUri && url.startsWith(host.workspaceUri);
      link.title = decodeURI(inWorkspace ? url.slice(host.workspaceUri.length) : href);
    }
  });
  // Milkdown's link input stops every keydown, so VS Code's webview never sees Cmd+V there: paste
  // ourselves, a workspace path made relative to the note.
  window.addEventListener(
    'keydown',
    (e) => {
      const input = (e.target as Element).closest?.('.milkdown input');
      if (input && e.code === 'KeyV' && e.metaKey && !e.altKey && !e.ctrlKey) {
        e.preventDefault();
        readClipboard(true).then((text) => document.execCommand('insertText', false, text.replace(/\s*\n\s*/g, ' ')));
      }
    },
    true,
  );
  window.addEventListener(
    'keydown',
    (e) => {
      const editor = active;
      if (isDrawingOpen() || !editor || ignore(e) || inPlot(e)) {
        return;
      }
      const inCodeBlock = (e.target as HTMLElement).closest?.('.cm-editor');
      if (e.key === 'Tab' && !e.altKey && !e.metaKey && !e.ctrlKey && !inCodeBlock) {
        const view = editor.view();
        // In a table cell (also inside a list) Tab moves between cells (gfm's keymap).
        if (!inCell(view.state) && (indentListItems(view, e.shiftKey) || shiftHeading(view, e.shiftKey))) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      // Cmd+Shift+V: paste without formatting (ProseMirror's plain text paste: one paragraph per line).
      if (e.code === 'KeyV' && e.metaKey && e.shiftKey && !e.altKey && !e.ctrlKey && !inCodeBlock) {
        e.preventDefault();
        e.stopPropagation();
        readClipboard().then((text) => editor.view().pasteText(text));
        return;
      }
      if (!e.altKey || e.metaKey || e.ctrlKey) {
        return;
      }
      const command = FORMAT_COMMANDS[e.code];
      if (e.code === 'KeyK') {
        e.preventDefault();
        e.stopPropagation();
        sendSelection(e.shiftKey);
      } else if (e.code === 'KeyD') {
        e.preventDefault();
        e.stopPropagation();
        editDrawing(editor);
      } else if (e.code === 'KeyF') {
        // Alt+F: plot the formula at the cursor (also from its input: stored first).
        e.preventDefault();
        e.stopPropagation();
        closeFormula(editor, false);
        plotAtCursor(editor.view());
      } else if (e.code === 'KeyT') {
        // Alt+T: a 3×3 table under the current block (in lists inside the item; the slash menu is off there).
        e.preventDefault();
        e.stopPropagation();
        editor.crepe.editor.action((ctx) => insertBlock(ctx.get(editorViewCtx), createTable(ctx, 3, 3), true));
        editor.view().focus();
      } else if (command) {
        e.preventDefault();
        e.stopPropagation();
        runFormatCommand(editor, command, undefined, e.shiftKey);
      } else if (e.code === REMOVE_HIGHLIGHT_KEY) {
        e.preventDefault();
        e.stopPropagation();
        runFormatCommand(editor, 'RemoveHighlight', undefined, e.shiftKey);
      } else if (HIGHLIGHT_KEYS[e.code]) {
        e.preventDefault();
        e.stopPropagation();
        runFormatCommand(editor, 'ToggleHighlight', HIGHLIGHT_KEYS[e.code], e.shiftKey);
      } else if (CLEAR_KEYS.includes(e.code)) {
        e.preventDefault();
        e.stopPropagation();
        clearFormatting(editor.view());
        editor.view().focus();
      } else if (e.code in HEADING_KEYS) {
        e.preventDefault();
        e.stopPropagation();
        setHeading(editor.view(), HEADING_KEYS[e.code]);
        editor.view().focus();
      }
    },
    true,
  );
}
