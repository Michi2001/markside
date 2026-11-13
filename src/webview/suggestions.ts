import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey, Selection } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view';
import { $prose } from '@milkdown/kit/utils';
import type { Suggestion } from '../suggestions';
import { post } from './host';
import { escapeHtml, inlineHtml, mathHtml } from './inline';

// Changes Claude suggests (Alt+Shift+K) are shown in the note's own text: removed words struck through,
// new words inserted as widgets, a small bar with Apply/Dismiss behind them. A suggestion whose quote
// can't be found in the rendered text falls back to a card below its block with a before/after diff.
// The note's text only changes when one is accepted (by the extension, in the Markdown source). Each
// editor keeps its own list (PDF view: one per note card and explanation).
type State = { list: Suggestion[]; set: DecorationSet };
const suggestionKey = new PluginKey<State>('mdlive-suggestions');

// Words shown around a change.
const CONTEXT_WORDS = 8;

export function setSuggestions(view: EditorView, list: Suggestion[]): void {
  view.dispatch(view.state.tr.setMeta(suggestionKey, list));
}

export const suggestionPlugin = $prose(
  () =>
    new Plugin<State>({
      key: suggestionKey,
      state: {
        init: () => ({ list: [], set: DecorationSet.empty }),
        apply: (tr, old, _old, state) => {
          const list: Suggestion[] | undefined = tr.getMeta(suggestionKey);
          return list || tr.docChanged ? { list: list ?? old.list, set: build(state.doc, list ?? old.list) } : old;
        },
      },
      props: {
        decorations: (state) => suggestionKey.getState(state)?.set,
        handleDOMEvents: {
          mouseover: (_view, e) => hover(e.target),
          mouseleave: () => hover(null),
        },
      },
    }),
);

function build(doc: ProseNode, suggestions: Suggestion[]): DecorationSet {
  return DecorationSet.create(
    doc,
    suggestions.flatMap(
      (s) =>
        inlineDecorations(doc, s) ?? [
          Decoration.widget(anchorPos(doc, s), (view, getPos) => card(view, s, getPos), {
            side: 1,
            ignoreSelection: true,
            stopEvent: () => true,
            key: `suggestion-${s.id}-${s.quote}-${s.body}-${s.why}`,
          }),
        ],
    ),
  );
}

// All parts of the suggestion under the pointer are emphasized together. Via a style sheet: changing
// classes on the editor's own DOM would make ProseMirror redraw the block (and the buttons under the pointer).
const hoverStyle = document.head.appendChild(document.createElement('style'));

function hover(target: EventTarget | null): boolean {
  const id = target instanceof Element ? target.closest('[data-suggestion]')?.getAttribute('data-suggestion') : null;
  const sel = id && `[data-suggestion="${CSS.escape(id)}"]`;
  hoverStyle.textContent = sel
    ? `${sel}.mdlive-sugg-del { background: color-mix(in srgb, var(--sugg-removed) 28%, transparent) }
       ${sel}.mdlive-sugg-ins { background: color-mix(in srgb, var(--sugg-added) 38%, transparent) }
       ${sel}.mdlive-sugg-row { border-color: var(--sugg); background: color-mix(in srgb, var(--sugg) 14%, transparent) }`
    : '';
  return false;
}

function words(text: string): Set<string> {
  return new Set(
    text
      .replace(/\]\([^)]*\)/g, ' ')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 2),
  );
}

// After the textblock containing most words of the quote's last line (the quote is Markdown source,
// the document rendered text; a quote spanning several blocks ends there). Of equally good blocks (the
// same text twice) the one whose place in the note is closest to where the extension found the quote
// (`position`, share of the source lines). A quote without matching words (a code fence, a formula)
// goes by `position` alone; one the extension didn't find (stale) to the end of the note.
function anchorPos(doc: ProseNode, { quote, position }: Suggestion): number {
  const lines = quote.split('\n').map(words).filter((w) => w.size > 0);
  const wanted = lines[lines.length - 1] ?? new Set<string>();
  const blocks: { end: number; score: number }[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) {
      return true;
    }
    const have = words(node.textContent);
    blocks.push({ end: pos + node.nodeSize, score: [...wanted].filter((w) => have.has(w)).length / (wanted.size || 1) });
    return false;
  });
  const top = Math.max(...blocks.map((b) => b.score));
  const byWords = top > 0.5;
  if (!blocks.length || (!byWords && position === undefined)) {
    return doc.content.size;
  }
  // Share of the document's size approximates the share of source lines better than the block index
  // (a code block is one textblock but many lines).
  const distance = (i: number) => (position === undefined ? i : Math.abs(blocks[i].end / doc.content.size - position));
  let best = -1;
  blocks.forEach((b, i) => {
    if ((!byWords || b.score === top) && (best === -1 || distance(i) < distance(best))) {
      best = i;
    }
  });
  return blocks[best].end;
}

// Atoms (formulas, code spans, `**`), words, punctuation and whitespace runs: a formula is diffed and rendered whole.
const ATOM = /(\$\$[\s\S]+?\$\$|\$[^$\n]+\$|`[^`\n]+`|\*\*)/;

function tokens(text: string): string[] {
  return text
    .split(ATOM)
    .flatMap((part, i) => (i % 2 ? [part] : part.split(/(\s+|[.,;:!?()]+)/)))
    .filter((t) => t !== '');
}

const isSpace = (t: string) => /^\s+$/.test(t);

type Op = { kind: 'same' | 'del' | 'ins'; token: string };

// Word diff via the longest common subsequence (quotes are a few lines, so the table stays small).
function diff(a: string[], b: string[]): Op[] {
  const width = b.length + 1;
  const lcs = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ kind: 'same', token: a[i++] });
      j++;
    } else if (j === b.length || (i < a.length && lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) {
      ops.push({ kind: 'del', token: a[i++] });
    } else {
      ops.push({ kind: 'ins', token: b[j++] });
    }
  }
  // A lone space between two changes belongs to them, so a changed phrase is marked as one piece.
  return ops.flatMap((op, k) =>
    op.kind === 'same' && isSpace(op.token) && ops[k - 1] && ops[k - 1].kind !== 'same' && ops[k + 1] && ops[k + 1].kind !== 'same'
      ? [{ kind: 'del' as const, token: op.token }, { kind: 'ins' as const, token: op.token }]
      : [op],
  );
}

const MATH = /^(\$\$[\s\S]+\$\$|\$[^$\n]+\$)$/;

// A source token as HTML: formulas via KaTeX, code spans, list markers at a line's start as bullets.
function tokenHtml(token: string, bold: boolean, lineStart: boolean, next: string | undefined): string {
  const text = lineStart && /^[-*+]$/.test(token) && isSpace(next ?? '') ? '•' : token;
  const inner = MATH.test(text) ? mathHtml(text) : text.startsWith('`') && text.length > 1 ? `<code>${escapeHtml(text.slice(1, -1))}</code>` : escapeHtml(text);
  return bold && !isSpace(text) ? `<strong>${inner}</strong>` : inner;
}

// One side of the diff: unchanged text cut to a few words around the changes, changed runs in `tag`.
// Empty if this side has no change (a pure insertion needs no "before" line).
function sideHtml(items: { token: string; changed: boolean }[], tag: 'del' | 'ins'): string {
  if (!items.some((it) => it.changed && !isSpace(it.token))) {
    return '';
  }
  // Words between each token and the nearest change, from the left and from the right.
  const near = items.map(() => Infinity);
  for (const order of [items.keys(), [...items.keys()].reverse()]) {
    let count = Infinity;
    for (const k of order) {
      const { token, changed } = items[k];
      count = changed ? 0 : count + (isSpace(token) || token === '**' ? 0 : 1);
      near[k] = Math.min(near[k], count);
    }
  }
  const keep = near.map((d) => d <= CONTEXT_WORDS);
  // No whitespace next to a cut, the ellipsis brings its own.
  keep.forEach((_, k) => {
    if (isSpace(items[k].token) && !items[k].changed && (keep[k - 1] === false || keep[k + 1] === false)) {
      keep[k] = false;
    }
  });
  let html = '';
  let bold = false;
  let open = false;
  let lineStart = true;
  items.forEach(({ token, changed }, k) => {
    if (token === '**') {
      bold = !bold;
      return;
    }
    if (!keep[k]) {
      if (keep[k - 1] !== false) {
        html += (open ? `</${tag}>` : '') + (k > 0 ? ' … ' : '… ');
        open = false;
      }
      lineStart = isSpace(token) ? token.includes('\n') : false;
      return;
    }
    if (changed !== open) {
      html += changed ? `<${tag}>` : `</${tag}>`;
      open = changed;
    }
    html += tokenHtml(token, bold, lineStart, items[k + 1]?.token);
    lineStart = isSpace(token) ? token.includes('\n') || lineStart : false;
  });
  return (html + (open ? `</${tag}>` : '')).replace(/ … $/, ' …').trim();
}

// Before and after as two lines (only the sides that changed), changed words marked on each.
function diffHtml(old: string, next: string): string {
  const ops = diff(tokens(old), tokens(next));
  const before = sideHtml(ops.filter((op) => op.kind !== 'ins').map((op) => ({ token: op.token, changed: op.kind === 'del' })), 'del');
  const after = sideHtml(ops.filter((op) => op.kind !== 'del').map((op) => ({ token: op.token, changed: op.kind === 'ins' })), 'ins');
  return [before && `<div class="suggestion-old">${before}</div>`, after && `<div class="suggestion-new">${after}</div>`].join('');
}

function card(view: EditorView, s: Suggestion, getPos: () => number | undefined): HTMLElement {
  const box = document.createElement('div');
  // The extension sets `position` only when it found the quote; without it Apply could only fail.
  const stale = s.position === undefined;
  box.className = stale ? 'mdlive-suggestion stale' : 'mdlive-suggestion';
  box.contentEditable = 'false';
  box.dataset.suggestion = s.id;
  box.innerHTML = `
    <div class="suggestion-head"><span class="suggestion-label">Suggested by Claude</span><span class="suggestion-title"></span></div>
    ${stale ? '<div class="suggestion-stale">The quoted text is no longer in the note.</div>' : ''}
    <div class="suggestion-diff">${diffHtml(s.quote, s.body)}</div>
    ${s.why ? '<div class="suggestion-why"></div>' : ''}
    <div class="suggestion-actions">${stale ? '' : '<button class="suggestion-accept">Apply</button>'}<button class="suggestion-reject">Dismiss</button></div>`;
  box.querySelector('.suggestion-title')!.innerHTML = inlineHtml(s.title);
  const why = box.querySelector('.suggestion-why');
  if (why) {
    why.innerHTML = inlineHtml(s.why);
  }
  wireAnswers(view, s, getPos, box);
  return box;
}

// ---------- Inline: the changes marked in the note's own text ----------

// The non-whitespace characters a token shows in the editor (Markdown syntax shows nothing, a formula
// is one object character like the editor's inline math node), each with the token's index.
function sourceChars(list: string[]): { ch: string; t: number }[] {
  const chars: { ch: string; t: number }[] = [];
  let lineStart = true;
  let marker = false;
  list.forEach((token, t) => {
    let shown: string;
    if (isSpace(token) || token === '**') {
      shown = '';
    } else if (MATH.test(token)) {
      shown = '\uFFFC';
    } else if (token.startsWith('`') && token.length > 1) {
      shown = token.slice(1, -1);
    } else if (lineStart && /^([-*+>]|#{1,6}|\d+)$/.test(token)) {
      shown = '';
      marker = true;
    } else if (marker && /^[.)]$/.test(token)) {
      shown = '';
    } else {
      shown = token.replace(/\\(?=[^\w\s])/g, '').replace(/^[*_~=]+|[*_~=]+$/g, '');
    }
    for (const ch of shown.replace(/\s/g, '').split('')) {
      chars.push({ ch, t });
    }
    if (!isSpace(token) && token !== '**') {
      marker = marker && shown === '';
    }
    lineStart = isSpace(token) ? token.includes('\n') || lineStart : token === '**' && lineStart;
  });
  return chars;
}

// The non-whitespace characters of the document with their positions; inline math is one object character.
function docChars(doc: ProseNode): { ch: string; from: number; to: number }[] {
  const chars: { ch: string; from: number; to: number }[] = [];
  doc.descendants((node, pos) => {
    if (node.isText) {
      node.text!.split('').forEach((ch, i) => /\s/.test(ch) || chars.push({ ch, from: pos + i, to: pos + i + 1 }));
      return false;
    }
    if (node.type.name === 'math_inline') {
      chars.push({ ch: '\uFFFC', from: pos, to: pos + node.nodeSize });
      return false;
    }
    return true;
  });
  return chars;
}

// Document range of every token of the quote, or nothing if the quote's shown text isn't in the document
// (of several occurrences the one closest to `position`, the share of the note where the extension found it).
function locate(doc: ProseNode, list: string[], position: number): ({ from: number; to: number } | undefined)[] | undefined {
  const src = sourceChars(list);
  const key = src.map((c) => c.ch).join('');
  const chars = docChars(doc);
  const text = chars.map((c) => c.ch).join('');
  let best = -1;
  for (let at = text.indexOf(key); key && at !== -1; at = text.indexOf(key, at + 1)) {
    const distance = (i: number) => Math.abs((i + key.length) / text.length - position);
    if (best === -1 || distance(at) < distance(best)) {
      best = at;
    }
  }
  if (best === -1) {
    return undefined;
  }
  const ranges: ({ from: number; to: number } | undefined)[] = list.map(() => undefined);
  src.forEach(({ t }, i) => {
    const { from, to } = chars[best + i];
    ranges[t] = { from: Math.min(ranges[t]?.from ?? from, from), to: Math.max(ranges[t]?.to ?? to, to) };
  });
  return ranges;
}

function inlineDecorations(doc: ProseNode, s: Suggestion): Decoration[] | undefined {
  if (s.position === undefined) {
    return undefined;
  }
  const ops = diff(tokens(s.quote), tokens(s.body));
  const old = ops.filter((op) => op.kind !== 'ins');
  const ranges = locate(doc, old.map((op) => op.token), s.position);
  if (!ranges) {
    return undefined;
  }
  const decorations: Decoration[] = [];
  const attrs = { 'data-suggestion': s.id };
  let lastEnd: number | undefined;
  let del: { from: number; to: number } | undefined;
  let ins = '';
  let insVisible = false;
  let end = 0;
  const touched: number[] = [];
  // Bold and line starts of the new text, for rendering inserted tokens.
  let bold = false;
  let lineStart = true;
  const flush = (next: number | undefined) => {
    if (del) {
      decorations.push(Decoration.inline(del.from, del.to, { class: 'mdlive-sugg-del', ...attrs }));
      end = Math.max(end, del.to);
      touched.push(del.from, del.to);
    }
    const at = del?.to ?? lastEnd ?? next;
    if (insVisible && at !== undefined) {
      const html = ins;
      const replaces = !!del;
      decorations.push(
        Decoration.widget(at, () => {
          const span = document.createElement('span');
          span.className = replaces ? 'mdlive-sugg-ins replaces' : 'mdlive-sugg-ins';
          span.dataset.suggestion = s.id;
          span.innerHTML = html;
          return span;
        }, { side: 1, ignoreSelection: true, key: `sugg-ins-${s.id}-${at}-${html}` }),
      );
      end = Math.max(end, at);
      touched.push(at);
    }
    del = undefined;
    ins = '';
    insVisible = false;
  };
  let o = 0;
  ops.forEach((op, k) => {
    const range = op.kind === 'ins' ? undefined : ranges[o++];
    if (op.kind === 'same' && range) {
      flush(range.from);
    }
    if (op.kind === 'del' && range) {
      del = { from: Math.min(del?.from ?? range.from, range.from), to: Math.max(del?.to ?? range.to, range.to) };
    }
    if (op.kind !== 'del') {
      if (op.token === '**') {
        bold = !bold;
      } else if (op.kind === 'ins') {
        ins += isSpace(op.token) ? (op.token.includes('\n') ? '<br>' : ' ') : tokenHtml(op.token, bold, lineStart, ops[k + 1]?.token);
        insVisible ||= !isSpace(op.token);
      }
      lineStart = isSpace(op.token) ? op.token.includes('\n') || lineStart : op.token === '**' && lineStart;
    }
    if (range) {
      lastEnd = range.to;
    }
  });
  flush(undefined);
  if (!decorations.length) {
    return undefined;
  }
  // A violet bar in the left margin of every changed block, so suggestions are found at a glance.
  const blocks = new Map<number, number>();
  for (const pos of touched) {
    const $pos = doc.resolve(pos);
    if ($pos.parent.isTextblock) {
      blocks.set($pos.before(), $pos.after());
    }
  }
  blocks.forEach((to, from) => decorations.push(Decoration.node(from, to, { class: 'mdlive-sugg-block' })));
  // Title, reason and buttons in a row below the block with the last change.
  const $end = doc.resolve(end);
  const after = $end.parent.isTextblock ? $end.after() : end;
  decorations.push(Decoration.widget(after, (view, getPos) => row(view, s, getPos), { side: 1, ignoreSelection: true, stopEvent: () => true, key: `sugg-row-${s.id}-${s.title}-${s.why}` }));
  return decorations;
}

function row(view: EditorView, s: Suggestion, getPos: () => number | undefined): HTMLElement {
  const box = document.createElement('div');
  box.className = 'mdlive-sugg-row';
  box.contentEditable = 'false';
  box.dataset.suggestion = s.id;
  box.innerHTML = `<span class="mdlive-sugg-spark"></span><span class="mdlive-sugg-text"><span class="mdlive-sugg-title"></span> <span class="mdlive-sugg-why"></span></span><button class="suggestion-accept" title="Apply">✓ Apply</button><button class="suggestion-reject" title="Dismiss">✕</button>`;
  box.querySelector('.mdlive-sugg-title')!.innerHTML = inlineHtml(s.title || 'Suggested by Claude');
  box.querySelector('.mdlive-sugg-why')!.innerHTML = inlineHtml(s.why);
  wireAnswers(view, s, getPos, box);
  return box;
}

function wireAnswers(view: EditorView, s: Suggestion, getPos: () => number | undefined, box: HTMLElement): void {
  const answer = (type: 'acceptSuggestion' | 'rejectSuggestion') => (e: Event) => {
    e.preventDefault();
    // The cursor goes to the change, so undoing it restores the cursor there instead of at the note's
    // start (history keeps the selection from before the change).
    const pos = getPos();
    if (type === 'acceptSuggestion' && pos !== undefined) {
      view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(pos), -1)).setMeta('addToHistory', false));
    }
    post({ type, id: s.id });
    setSuggestions(view, (suggestionKey.getState(view.state)?.list ?? []).filter((q) => q.id !== s.id));
  };
  box.querySelector('.suggestion-accept')?.addEventListener('mousedown', answer('acceptSuggestion'));
  box.querySelector('.suggestion-reject')!.addEventListener('mousedown', answer('rejectSuggestion'));
}
