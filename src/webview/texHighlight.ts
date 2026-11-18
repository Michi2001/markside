// Code-editor-style highlighting in Crepe's inline formula input (a bare ProseMirror view without
// plugins), painted with the CSS Custom Highlight API so the input's DOM stays untouched. Colors by
// meaning: structure commands and functions (`\frac`, `\sqrt`, `\sum`, `\sin`), symbol commands
// (`\alpha`, `\cdot`), numbers, operators, the text of `\text{…}`; syntax (`{}`, `^`, `_`, `&`) is
// muted so the content stands out. The group at the caret (the bracket pair next to it, else the
// innermost one around it) gets a background with accent brackets; unmatched `{`/`}` and the spot
// KaTeX reports are underlined red. `(`/`[` only count when they pair up, intervals like `[0, 1)` are
// fine in math.

const INPUT = '.milkdown-latex-inline-edit .ProseMirror, .mdlive-plot-input';
const VISIBLE_INPUT = '.milkdown-latex-inline-edit[data-show="true"] .ProseMirror';
const NAMES = ['structure', 'symbol', 'number', 'operator', 'text', 'syntax', 'group', 'group-bracket', 'error'];
const PRIORITY: Record<string, number> = { group: 0, text: 2, 'group-bracket': 3, error: 4 };
const STRUCTURE = new Set(
  (
    'frac dfrac tfrac cfrac sqrt sum prod coprod int iint iiint oint lim limsup liminf max min sup inf ' +
    'arg det exp log ln lg sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh ' +
    'left right middle big Big bigg Bigg begin end binom dbinom tbinom overset underset stackrel ' +
    'overline underline overbrace underbrace hat bar vec dot ddot tilde widehat widetilde ' +
    'mathrm mathbf mathit mathcal mathbb mathsf mathfrak mathtt boldsymbol operatorname ' +
    'text textrm textbf textit mbox'
  ).split(' '),
);
const TEXT = new Set(['text', 'textrm', 'textbf', 'textit', 'mbox', 'operatorname', 'mathrm']);
const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}', '\\{': '\\}' };
const CLOSE: Record<string, string> = Object.fromEntries(Object.entries(OPEN).map(([open, close]) => [close, open]));
const TOKEN = /\\[a-zA-Z]+|\\[{}]|\\.|\d+(?:\.\d+)?|[+\-*/=<>]|[{}()[\]^_&]/g;

export type Span = { from: number; to: number };
type Pair = { open: Span; close: Span };

let installed = false;
let error: Span | undefined;

export function installTexHighlight(): void {
  if (installed) {
    return;
  }
  installed = true;
  document.addEventListener('selectionchange', () => refreshTexHighlight());
  document.addEventListener('focusout', () => requestAnimationFrame(() => refreshTexHighlight()));
}

// The span KaTeX reports as wrong, underlined until the next call.
export function setTexError(span: Span | undefined): void {
  error = span;
  refreshTexHighlight();
}

// Repaints the highlights for the focused formula input, else the visible one, or clears them.
export function refreshTexHighlight(): void {
  const input = document.activeElement?.closest?.(INPUT) ?? document.querySelector(VISIBLE_INPUT);
  const ranges = new Map<string, Range[]>(NAMES.map((name) => [name, []]));
  if (input) {
    paint(input, ranges);
  } else {
    error = undefined;
  }
  for (const [name, list] of ranges) {
    const highlight = new Highlight(...list);
    highlight.priority = PRIORITY[name] ?? 1;
    CSS.highlights.set(`mdlive-tex-${name}`, highlight);
  }
}

function paint(input: Element, ranges: Map<string, Range[]>): void {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(input, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    nodes.push(walker.currentNode as Text);
  }
  const text = nodes.map((node) => node.data).join('');
  if (!nodes.length) {
    return;
  }
  const add = (name: string, span: Span) => {
    const r = document.createRange();
    r.setStart(...locate(nodes, Math.min(span.from, text.length)));
    r.setEnd(...locate(nodes, Math.min(span.to, text.length)));
    ranges.get(name)!.push(r);
  };

  const stacks = new Map<string, { span: Span; text: boolean }[]>();
  const pairs: Pair[] = [];
  const commands: Span[] = [];
  let textArg = false; // the next `{` opens the argument of `\text` & co.
  for (const match of text.matchAll(TOKEN)) {
    const token = match[0];
    const span = { from: match.index, to: match.index + token.length };
    const opensText = textArg && token === '{';
    textArg = false;
    if (OPEN[token]) {
      const stack = stacks.get(token) ?? [];
      stacks.set(token, stack);
      stack.push({ span, text: opensText });
      if (token === '{') {
        add('syntax', span);
      }
    } else if (CLOSE[token]) {
      const open = stacks.get(CLOSE[token])?.pop();
      if (open) {
        pairs.push({ open: open.span, close: span });
        if (open.text) {
          add('text', { from: open.span.to, to: span.from });
        }
      } else if (token === '}' || token === '\\}') {
        add('error', span);
      }
      if (token === '}') {
        add('syntax', span);
      }
    } else if (/^\\[a-zA-Z]+$/.test(token)) {
      const name = token.slice(1);
      commands.push(span);
      add(STRUCTURE.has(name) ? 'structure' : 'symbol', span);
      textArg = TEXT.has(name) && text[span.to] === '{';
    } else if (token.startsWith('\\')) {
      add('syntax', span);
    } else if (/^\d/.test(token)) {
      add('number', span);
    } else if ('+-*/=<>'.includes(token)) {
      add('operator', span);
    } else {
      add('syntax', span);
    }
  }
  [...(stacks.get('{') ?? []), ...(stacks.get('\\{') ?? [])].forEach((entry) => add('error', entry.span));
  if (error) {
    add('error', error.to > error.from ? error : { from: error.from, to: error.from + 1 });
  }

  const caret = caretIn(input, nodes);
  if (caret === undefined) {
    return;
  }
  const tint = (pair: Pair) => {
    add('group', { from: pair.open.from, to: pair.close.to });
    add('group-bracket', pair.open);
    add('group-bracket', pair.close);
  };
  // On a command (`\frac|`), all its `{…}` arguments are tinted.
  const command = commands.find((span) => span.from < caret && caret <= span.to);
  if (command) {
    let args = 0;
    for (let pos = command.to, arg; (arg = pairs.find((p) => p.open.from === pos && text[pos] === '{')); pos = arg.close.to) {
      tint(arg);
      args++;
    }
    if (args) {
      return;
    }
  }
  const next = (pair: Pair) => pair.open.from === caret || pair.close.from === caret;
  const prev = (pair: Pair) => pair.open.to === caret || pair.close.to === caret;
  const inside = pairs.filter((pair) => pair.open.to <= caret && caret <= pair.close.from);
  const group =
    pairs.find(prev) ?? pairs.find(next) ?? inside.reduce<Pair | undefined>((best, pair) => (!best || pair.open.from > best.open.from ? pair : best), undefined);
  if (group) {
    tint(group);
  }
}

function locate(nodes: Text[], offset: number): [Text, number] {
  for (const node of nodes) {
    if (offset <= node.data.length) {
      return [node, offset];
    }
    offset -= node.data.length;
  }
  const last = nodes[nodes.length - 1];
  return [last, last.data.length];
}

// The caret's offset in the input's text, or undefined if there is a selection or it is elsewhere.
function caretIn(input: Element, nodes: Text[]): number | undefined {
  const sel = window.getSelection();
  if (!sel?.isCollapsed || !sel.focusNode || !input.contains(sel.focusNode)) {
    return undefined;
  }
  let offset = 0;
  for (const node of nodes) {
    if (node === sel.focusNode) {
      return offset + sel.focusOffset;
    }
    offset += node.data.length;
  }
  return undefined;
}
