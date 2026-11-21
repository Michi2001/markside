import katex from 'katex';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { NodeSelection, Plugin, TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView, NodeView } from '@milkdown/kit/prose/view';
import type { RemarkPlugin } from '@milkdown/kit/transformer';
import { $nodeSchema, $prose, $view } from '@milkdown/kit/utils';
import { autoPair } from './autoPair';
import { type Compiled, type Env, canonicalName, compile, multiLetterNames } from './calc';
import { isDark } from './mermaid';

// ```plot code blocks: functions drawn on a canvas, with sliders for their parameters (Desmos-like).
// Stored verbatim as a fenced code block, one definition per line (LaTeX or plain math):
//   f(x) = a \sin(b x)     a named curve (other curves may call it), `y = …` or a bare expression too
//   a = 1.5 [0, 5, 0.1]    a slider: value [min, max, step] (range and step optional)
//   k = 2a                 a constant computed from others
//   x = [-10, 10]          the visible range (`y = [..]` too; without it y fits the curves)
//   % comment
// A width set by dragging the corners goes into the fence's info string: ```plot width=720.
// Dragging a slider redraws live and writes the value into the block on release.

type MdNode = { type: string; lang?: string | null; meta?: string | null; value?: string; children?: MdNode[] };

type Curve = { line: number; text: string; name?: string; param: string; compiled?: Compiled; hidden: boolean };
type Slider = { line: number; name: string; value: number; min: number; max: number; step?: number };
type Constant = { line: number; text: string; name: string; compiled?: Compiled };
type Problem = { line: number; text: string; message: string };
type Model = {
  curves: Curve[];
  sliders: Slider[];
  constants: Constant[];
  problems: Problem[];
  x?: [number, number];
  y?: [number, number];
  // Multi-letter names defined in the plot, for rendering them as words.
  words: { functions: string[]; variables: string[] };
};
type Box = { x0: number; x1: number; y0: number; y1: number };

// A single letter, a Greek letter or a longer name (`SigMult`, also as `\operatorname{SigMult}`).
const NAME = String.raw`(?:\\(?:operatorname|mathrm)\{[a-zA-Z]+\}|\\[a-zA-Z]+|[a-zA-Z]+)(?:_(?:\{[\w\s,.]+\}|\w))?`;
const NUM = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?`;
const RANGE = new RegExp(String.raw`^([xy])\s*=\s*\[\s*(${NUM})\s*,\s*(${NUM})\s*\]$`);
const FUNCTION = new RegExp(String.raw`^(${NAME})\s*\(\s*([a-zA-Z])\s*\)\s*=(.*)$`);
const ASSIGN = new RegExp(String.raw`^(${NAME})\s*=(.*)$`);
const SLIDER = new RegExp(String.raw`^(${NUM})(?:\s*\[\s*(${NUM})\s*,\s*(${NUM})\s*(?:,\s*(${NUM})\s*)?\])?$`);
const NEW_SLIDER = (name: string) => `${name} = 1 [-10, 10]`;

const COLORS = {
  light: ['#c74440', '#2d70b3', '#388c46', '#6042a6', '#e8710a', '#333333'],
  dark: ['#ff7b72', '#58a6ff', '#56d364', '#bc8cff', '#ffa657', '#d0d0d0'],
};
// Curves are sampled twice per CSS pixel.
const SAMPLES_PER_PX = 2;
const HOVER_PX = 20;
const MIN_WIDTH = 280;

function normalizeName(raw: string): string {
  const plain = raw.replace(/^\\(?:operatorname|mathrm)\{([a-zA-Z]+)\}/, '$1');
  const [, base, sub1, sub2] = /^(\\?[a-zA-Z]+)(?:_(?:\{([\w\s,.]+)\}|(\w)))?$/.exec(plain)!;
  return canonicalName(base, sub1?.replace(/\s+/g, '') ?? sub2);
}

function parsePlot(source: string): Model {
  const model: Model = { curves: [], sliders: [], constants: [], problems: [], words: { functions: [], variables: [] } };
  const exprs = new Map<Curve | Constant, string>();
  source.split('\n').forEach((raw, line) => {
    if (!raw.trim() || raw.trim().startsWith('%') || raw.trim().startsWith('//')) {
      return;
    }
    const { text, hidden } = splitHidden(raw.trim());
    const range = RANGE.exec(text);
    const func = FUNCTION.exec(text);
    const assign = ASSIGN.exec(text);
    if (range) {
      const [lo, hi] = [Number(range[2]), Number(range[3])];
      if (lo < hi) {
        model[range[1] as 'x' | 'y'] = [lo, hi];
      } else {
        model.problems.push({ line, text, message: 'the range must go from small to large' });
      }
    } else if (func) {
      const curve: Curve = { line, text, name: normalizeName(func[1]), param: func[2], hidden };
      model.curves.push(curve);
      exprs.set(curve, func[3]);
    } else if (assign && normalizeName(assign[1]) === 'y') {
      const curve: Curve = { line, text, param: 'x', hidden };
      model.curves.push(curve);
      exprs.set(curve, assign[2]);
    } else if (assign && normalizeName(assign[1]) === 'x') {
      model.problems.push({ line, text, message: 'x is the variable of the curves' });
    } else if (assign) {
      const name = normalizeName(assign[1]);
      const slider = SLIDER.exec(assign[2].trim());
      if (slider) {
        const value = Number(slider[1]);
        const [min, max] = slider[2] !== undefined ? [Number(slider[2]), Number(slider[3])] : [Math.min(-10, value), Math.max(10, value)];
        const step = slider[4] !== undefined && Number(slider[4]) > 0 ? Number(slider[4]) : undefined;
        model.sliders.push({ line, name, value, min: Math.min(min, max), max: Math.max(min, max), step });
      } else {
        const constant: Constant = { line, text, name };
        model.constants.push(constant);
        exprs.set(constant, assign[2]);
      }
    } else if (text.includes('=')) {
      model.problems.push({ line, text, message: 'expected f(x) = …, y = …, a = 1 [0, 5] or x = [-10, 10]' });
    } else {
      const curve: Curve = { line, text: `y = ${text}`, param: 'x', hidden };
      model.curves.push(curve);
      exprs.set(curve, text);
    }
  });
  const functions = new Set(model.curves.flatMap((curve) => (curve.name ? [curve.name] : [])));
  const variables = new Set([...model.sliders, ...model.constants].map((item) => item.name));
  model.words = { functions: multiLetterNames([...functions]), variables: multiLetterNames([...variables]) };
  for (const [item, expr] of exprs) {
    try {
      item.compiled = compile(expr, functions, variables);
    } catch (error) {
      model.problems.push({ line: item.line, text: item.text, message: (error as Error).message });
    }
  }
  model.problems.sort((a, b) => a.line - b.line);
  return model;
}

// Variables used but not defined: offered as new sliders.
function freeNames(model: Model): string[] {
  const defined = new Set(['x', 'y', ...model.sliders.map((s) => s.name), ...model.constants.map((c) => c.name)]);
  const free = new Set<string>();
  for (const item of [...model.curves, ...model.constants]) {
    for (const name of item.compiled?.names ?? []) {
      if (!defined.has(name) && !('param' in item && item.param === name)) {
        free.add(name);
      }
    }
  }
  return [...free].sort();
}

function environment(model: Model): Env {
  const env: Env = { vars: {}, funcs: {} };
  for (const slider of model.sliders) {
    env.vars[slider.name] = slider.value;
  }
  // Twice, so a constant may use one defined below it.
  for (let pass = 0; pass < 2; pass++) {
    for (const constant of model.constants) {
      if (constant.compiled) {
        env.vars[constant.name] = constant.compiled.run(env);
      }
    }
  }
  let depth = 0;
  for (const { name, param, compiled } of model.curves) {
    if (name && compiled) {
      env.funcs[name] = (v) => {
        // f(x) = f(x) + 1 would never end.
        if (depth > 50) {
          return NaN;
        }
        depth++;
        const value = compiled.run({ vars: { ...env.vars, [param]: v }, funcs: env.funcs });
        depth--;
        return value;
      };
    }
  }
  return env;
}

function curveFunction(curve: Curve, env: Env): ((x: number) => number) | undefined {
  const compiled = curve.compiled;
  if (!compiled) {
    return undefined;
  }
  const scope: Env = { vars: { ...env.vars }, funcs: env.funcs };
  return (x) => {
    scope.vars[curve.param] = x;
    return compiled.run(scope);
  };
}

// 1, 2 or 5 times a power of ten, so that `range` holds about `count` steps.
function niceStep(range: number, count: number): number {
  const raw = range / Math.max(count, 1);
  const pow = 10 ** Math.floor(Math.log10(raw));
  const m = raw / pow;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * pow;
}

function decimals(step: number): number {
  return Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
}

function formatNumber(v: number, step?: number): string {
  const text = step ? v.toFixed(decimals(step)) : String(Number(v.toPrecision(10)));
  return text.replace(/^-(0\.?0*)$/, '$1');
}

function sliderStep(slider: Slider): number {
  return slider.step ?? niceStep(slider.max - slider.min, 200);
}

function sliderLine(slider: Slider): string {
  const step = slider.step !== undefined ? `, ${formatNumber(slider.step)}` : '';
  return `${slider.name} = ${formatNumber(slider.value, sliderStep(slider))} [${formatNumber(slider.min)}, ${formatNumber(slider.max)}${step}]`;
}

// Plain function names as LaTeX commands, so `sin(x)` doesn't show as s·i·n; the plot's own
// multi-letter names as upright (functions) or italic (variables) words.
function toTex(text: string, words: Model['words']): string {
  let result = text
    .replace(/(?<![\\a-zA-Z])(arcsin|arccos|arctan|sinh|cosh|tanh|sin|cos|tan|cot|sec|csc|ln|log|exp|max|min|pi)(?![a-zA-Z])/g, '\\$1')
    .replace(/\*/g, '\\cdot ');
  for (const [list, command] of [
    [words.functions, 'operatorname'],
    [words.variables, 'mathit'],
  ] as const) {
    for (const word of list) {
      result = result
        .replace(new RegExp(String.raw`\\(?:operatorname|mathrm)\{${word}\}`, 'g'), word)
        .replace(new RegExp(String.raw`(?<![\\a-zA-Z])${word}(?![a-zA-Z])`, 'g'), `\\${command}{${word}}`);
    }
  }
  return result;
}

function tex(text: string, words: Model['words']): string {
  return katex.renderToString(toTex(text, words), { throwOnError: false });
}

// A curve hidden by clicking its dot keeps a LaTeX comment, so KaTeX ignores it too.
const HIDDEN = /\s*%\s*hidden\s*$/;

function splitHidden(text: string): { text: string; hidden: boolean } {
  return { text: text.replace(HIDDEN, ''), hidden: HIDDEN.test(text) };
}

function withHidden(text: string, hidden: boolean): string {
  return hidden && text ? `${text} % hidden` : text;
}

// Moves line `from` before line `before` (-1: to the end); `at` is its new index.
function moveLine(lines: string[], from: number, before: number): { source: string; at: number } {
  const rest = [...lines];
  const [text] = rest.splice(from, 1);
  while (rest.length && !rest[rest.length - 1].trim()) {
    rest.pop();
  }
  const at = before === -1 ? rest.length : before > from ? before - 1 : before;
  rest.splice(at, 0, text);
  return { source: rest.join('\n'), at };
}

// ---------- Markdown ----------

function convertPlots(node: MdNode): void {
  node.children = node.children?.map((child) => {
    convertPlots(child);
    return child.type === 'code' && child.lang?.toLowerCase() === 'plot' ? { type: 'plot-block', value: child.value, meta: child.meta } : child;
  });
}

export const remarkPlots: RemarkPlugin = {
  plugin: () => (tree) => convertPlots(tree as unknown as MdNode),
  options: {},
};

const plotSchema = $nodeSchema('plot-block', () => ({
  group: 'block',
  atom: true,
  // width: px set by resizing, 0 = automatic.
  attrs: { value: { default: '', validate: 'string' }, width: { default: 0, validate: 'number' } },
  parseDOM: [
    {
      tag: 'div[data-type="plot-block"]',
      getAttrs: (dom) => ({ value: (dom as HTMLElement).dataset.value ?? '', width: Number((dom as HTMLElement).dataset.width ?? 0) }),
    },
  ],
  toDOM: (node) => ['div', { 'data-type': 'plot-block', 'data-value': node.attrs.value, 'data-width': String(node.attrs.width) }],
  parseMarkdown: {
    match: ({ type }) => type === 'plot-block',
    runner: (state, node, type) => {
      const width = Number(/(?:^|\s)width=(\d+)/.exec((node.meta as string | undefined) ?? '')?.[1] ?? 0);
      state.addNode(type, { value: node.value as string, width });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'plot-block',
    runner: (state, node) => {
      state.addNode('code', undefined, node.attrs.value, { lang: 'plot', ...(node.attrs.width ? { meta: `width=${node.attrs.width}` } : {}) });
    },
  },
}));

// The next plot view opens its source for editing (a plot just inserted by the user).
let editNext = false;

// A code block typed as ```plot (or switched to that language) becomes a plot right away.
const plotCodeBlocks = $prose(
  () =>
    new Plugin({
      appendTransaction: (trs, _old, state) => {
        if (!trs.some((tr) => tr.docChanged)) {
          return null;
        }
        const found: { pos: number; node: ProseNode }[] = [];
        state.doc.descendants((node, pos) => {
          if (node.type.name === 'code_block' && String(node.attrs.language).toLowerCase() === 'plot') {
            found.push({ pos, node });
          }
          return !node.isTextblock;
        });
        if (found.length === 0) {
          return null;
        }
        const tr = state.tr;
        for (const { pos, node } of found.reverse()) {
          tr.replaceWith(pos, pos + node.nodeSize, state.schema.nodes['plot-block'].create({ value: node.textContent }));
        }
        editNext = true;
        return tr;
      },
    }),
);

// Inserts a block (plot, table) after the block with the cursor, in place of an empty top-level
// paragraph. In a list item it goes into the item, under its text. Returns the block's position.
export function insertBlock(view: EditorView, node: ProseNode, select: boolean): number {
  const { $from } = view.state.selection;
  const tr = view.state.tr;
  let pos: number;
  if ($from.depth === 1 && $from.parent.isTextblock && $from.parent.content.size === 0) {
    pos = $from.before();
    tr.replaceWith(pos, $from.after(), node);
  } else {
    pos = $from.parent.isTextblock ? $from.after() : view.state.selection.to;
    tr.insert(pos, node);
  }
  if (select) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
  }
  view.dispatch(tr.scrollIntoView());
  return pos;
}

// Inserts a plot (see insertBlock). An empty plot opens its source for editing.
export function insertPlot(view: EditorView, source: string): void {
  editNext = !source;
  insertBlock(view, view.state.schema.nodes['plot-block'].create({ value: source }), false);
}

// Alt+F: plots the formula at the cursor (selected, or right before/after it) with a slider for each
// of its parameters; without one an empty plot to fill in.
export function plotAtCursor(view: EditorView): void {
  const { selection } = view.state;
  const $cursor = (selection as TextSelection).$cursor;
  const formula =
    selection instanceof NodeSelection
      ? selection.node
      : [$cursor?.nodeBefore, $cursor?.nodeAfter].find((node) => node?.type.name === 'math_inline');
  const value = formula?.type.name === 'math_inline' ? (formula.attrs.value as string).trim() : '';
  insertPlot(view, value ? plotSource(value) : '');
}

function plotSource(formula: string): string {
  let line = formula;
  if (!parsePlot(line).curves.length) {
    // `E = mc^2`, `x^2 = 4`: plot the side with x (else the right-hand side).
    const sides = line.split('=');
    line = `y = ${(sides.find((side) => /x/.test(side)) ?? sides[sides.length - 1]).trim()}`;
  }
  return [line, ...freeNames(parsePlot(line)).map(NEW_SLIDER)].join('\n');
}

// ---------- Node view ----------

const live = new Set<PlotView>();

// The plot clicked last: its wheel zooms (`.active` shows it) until a click elsewhere.
let activePlot: PlotView | undefined;
window.addEventListener(
  'pointerdown',
  (e) => {
    const dom = (e.target as Element).closest?.('.mdlive-plot');
    const plot = [...live].find((p) => p.dom === dom);
    if (plot !== activePlot) {
      activePlot?.dom.classList.remove('active');
      plot?.dom.classList.add('active');
      activePlot = plot;
    }
  },
  true,
);
let themeObserver: MutationObserver | undefined;

class PlotView implements NodeView {
  dom = document.createElement('div');
  private stage = document.createElement('div');
  private canvas = document.createElement('canvas');
  private info = document.createElement('div');
  private model!: Model;
  private box?: Box;
  // The user panned or zoomed: the view no longer follows the curves.
  private userBox = false;
  private shape = '';
  private hover?: { curve: number; x: number };
  private drag?: { x: number; y: number; box: Box };
  private area?: HTMLTextAreaElement;
  private rows = new Map<number, { el: HTMLElement; math: HTMLElement; input: HTMLElement }>();
  private editing?: { line: number; input: HTMLElement; original: string; hidden: boolean };
  // The row to edit once the list is rebuilt.
  private focusLine?: number;
  // The source this view wrote itself (slider released), so `update` doesn't rebuild the sliders.
  private written?: { source: string; rebuild: boolean };
  private resize = new ResizeObserver(() => this.draw());
  private sizeLabel = document.createElement('div');
  private fitY = false;

  constructor(
    private node: ProseNode,
    private view: EditorView,
    private getPos: () => number | undefined,
  ) {
    this.dom.className = 'mdlive-plot';
    this.dom.contentEditable = 'false';
    // Dragging a slider or the canvas must never drag the block itself.
    this.dom.addEventListener('dragstart', (e) => e.preventDefault());
    this.stage.className = 'mdlive-plot-stage';
    this.info.className = 'mdlive-plot-info';
    const tools = document.createElement('div');
    tools.className = 'mdlive-plot-tools';
    const tool = (label: string, title: string, run: () => void) => {
      const button = tools.appendChild(document.createElement('button'));
      button.textContent = label;
      button.title = title;
      button.addEventListener('click', run);
    };
    tool('+', 'Zoom in', () => this.zoom(0.8));
    tool('−', 'Zoom out', () => this.zoom(1.25));
    tool('⟲', 'Reset view', () => {
      this.userBox = false;
      this.box = undefined;
      this.draw();
    });
    tool('✎', 'Edit the source text', () => this.edit());
    this.stage.append(this.canvas, tools);
    // A wrapper: the container query (style.css) can only lay out the plot's descendants.
    const body = this.dom.appendChild(document.createElement('div'));
    body.className = 'mdlive-plot-body';
    body.append(this.stage, this.info);
    // Corner handles like images: they set the width; the list moves beside or below the graph by
    // the container query on the plot's own width.
    this.sizeLabel.className = 'mdlive-plot-size';
    this.dom.append(this.sizeLabel);
    for (const corner of ['nw', 'ne', 'sw', 'se'] as const) {
      const handle = this.dom.appendChild(document.createElement('div'));
      handle.className = `mdlive-plot-resize ${corner}`;
      handle.title = 'Drag to resize, double-click for the automatic width';
      handle.addEventListener('pointerdown', (e) => this.startResize(e, corner.endsWith('w') ? -1 : 1));
      handle.addEventListener('dblclick', () => this.setWidth(0));
    }
    this.applyWidth();
    // Double-click on the graph or the frame selects the plot as a whole (like an image); the list
    // keeps its own clicks (editing a row, toggling a curve).
    this.dom.addEventListener('dblclick', (e) => {
      const pos = this.getPos();
      if (pos !== undefined && !(e.target as Element).closest('.mdlive-plot-info, .mdlive-plot-tools, .mdlive-plot-resize, textarea')) {
        e.preventDefault();
        this.view.focus();
        this.view.dispatch(this.view.state.tr.setSelection(NodeSelection.create(this.view.state.doc, pos)));
      }
    });
    this.apply(node.attrs.value, true);
    this.listen();
    this.resize.observe(this.stage);
    this.resize.observe(this.info);
    live.add(this);
    themeObserver ??= new MutationObserver(() => live.forEach((plot) => plot.draw()));
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    if (editNext) {
      editNext = false;
      setTimeout(() => this.startEdit(-1));
    }
  }

  private apply(source: string, rebuild: boolean): void {
    this.model = parsePlot(source);
    // New curves or ranges: fit the view again (not for slider changes, the view would jump).
    const shape = JSON.stringify([this.model.curves.map((c) => c.text), this.model.constants.map((c) => c.text), this.model.x, this.model.y]);
    if (shape !== this.shape && !this.userBox) {
      this.box = undefined;
    }
    this.shape = shape;
    if (rebuild && !this.area) {
      this.renderInfo();
    }
    this.draw();
  }

  private listen(): void {
    const canvas = this.canvas;
    canvas.addEventListener('pointerdown', (e) => {
      if (e.button === 0 && this.box) {
        this.drag = { x: e.clientX, y: e.clientY, box: { ...this.box } };
        canvas.setPointerCapture(e.pointerId);
      }
    });
    canvas.addEventListener('pointermove', (e) => {
      const rect = canvas.getBoundingClientRect();
      if (this.drag) {
        const { box } = this.drag;
        const dx = ((e.clientX - this.drag.x) / rect.width) * (box.x1 - box.x0);
        const dy = ((e.clientY - this.drag.y) / rect.height) * (box.y1 - box.y0);
        this.box = { x0: box.x0 - dx, x1: box.x1 - dx, y0: box.y0 + dy, y1: box.y1 + dy };
        this.userBox = true;
        this.hover = undefined;
      } else {
        this.hover = this.nearestCurve(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
      }
      this.draw();
    });
    canvas.addEventListener('pointerup', () => (this.drag = undefined));
    canvas.addEventListener('pointerleave', () => {
      this.hover = undefined;
      this.draw();
    });
    // The wheel zooms around the pointer (like Desmos); a pinch (Ctrl+wheel) sends smaller deltas.
    // Only once the plot was clicked (`activePlot`), so scrolling the page never zooms a plot it passes;
    // a pinch always zooms.
    canvas.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey && activePlot !== this) {
          return;
        }
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const factor = Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
        this.zoom(factor, (e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height);
      },
      { passive: false },
    );
  }

  // `fx`/`fy`: the fixed point as fraction of the canvas (from the top left).
  private zoom(factor: number, fx = 0.5, fy = 0.5): void {
    if (!this.box) {
      return;
    }
    const { x0, x1, y0, y1 } = this.box;
    const cx = x0 + fx * (x1 - x0);
    const cy = y1 - fy * (y1 - y0);
    this.box = { x0: cx + (x0 - cx) * factor, x1: cx + (x1 - cx) * factor, y0: cy + (y0 - cy) * factor, y1: cy + (y1 - cy) * factor };
    this.userBox = true;
    this.draw();
  }

  private functions(): (((x: number) => number) | undefined)[] {
    const env = environment(this.model);
    return this.model.curves.map((curve) => curveFunction(curve, env));
  }

  private nearestCurve(px: number, py: number, width: number, height: number): { curve: number; x: number } | undefined {
    const box = this.box;
    if (!box) {
      return undefined;
    }
    const x = box.x0 + (px / width) * (box.x1 - box.x0);
    let best: { curve: number; x: number } | undefined;
    let bestDistance = HOVER_PX;
    this.functions().forEach((fn, curve) => {
      const y = this.model.curves[curve].hidden ? undefined : fn?.(x);
      if (y !== undefined && Number.isFinite(y)) {
        const distance = Math.abs(height - ((y - box.y0) / (box.y1 - box.y0)) * height - py);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = { curve, x };
        }
      }
    });
    return best;
  }

  // Without a y range the view fits the curves (2nd to 98th percentile, so poles don't flatten them).
  // `xRange`: keep these x bounds and fit only y (slider moves).
  private fit(fns: (((x: number) => number) | undefined)[], width: number, height: number, xRange?: [number, number]): Box {
    const [x0, x1] = xRange ?? this.model.x ?? [-10, 10];
    if (this.model.y) {
      return { x0, x1, y0: this.model.y[0], y1: this.model.y[1] };
    }
    const ys: number[] = [];
    for (const fn of fns.filter((_, i) => !this.model.curves[i].hidden)) {
      for (let i = 0; fn && i <= 200; i++) {
        const y = fn(x0 + ((x1 - x0) * i) / 200);
        if (Number.isFinite(y)) {
          ys.push(y);
        }
      }
    }
    if (ys.length === 0) {
      const half = ((x1 - x0) / 2) * (height / width);
      return { x0, x1, y0: -half, y1: half };
    }
    ys.sort((a, b) => a - b);
    let lo = ys[Math.floor(ys.length * 0.02)];
    let hi = ys[Math.ceil(ys.length * 0.98) - 1];
    if (hi - lo < 1e-9) {
      lo -= 1;
      hi += 1;
    }
    const pad = (hi - lo) * 0.1;
    return { x0, x1, y0: lo - pad, y1: hi + pad };
  }

  draw(): void {
    const width = this.stage.clientWidth;
    if (!width) {
      return;
    }
    // Next to the list (wide plots, see style.css) the graph is at least as tall as the list.
    const side = this.info.offsetLeft !== this.stage.offsetLeft;
    const base = side ? Math.min(Math.max(width * 0.6, 260), 600) : Math.min(Math.max(width * 0.6, 180), 380);
    const height = Math.round(side ? Math.max(base, Math.min(this.info.offsetHeight, 640)) : base);
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(width * dpr) || this.canvas.height !== Math.round(height * dpr)) {
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
      this.canvas.style.height = `${height}px`;
    }
    const fns = this.functions();
    // While a slider moves, y follows the curves so they stay visible; x stays as the user left it.
    if (this.fitY && this.box) {
      this.box = this.fit(fns, width, height, [this.box.x0, this.box.x1]);
    }
    this.fitY = false;
    this.box ??= this.fit(fns, width, height);
    const box = this.box;
    const ctx = this.canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const sx = (x: number) => ((x - box.x0) / (box.x1 - box.x0)) * width;
    const sy = (y: number) => height - ((y - box.y0) / (box.y1 - box.y0)) * height;
    const style = getComputedStyle(this.canvas);
    const fg = style.color;
    ctx.font = `11px ${style.fontFamily}`;

    // Grid, axes and labels.
    const xStep = niceStep(box.x1 - box.x0, width / 90);
    const yStep = niceStep(box.y1 - box.y0, height / 60);
    const xTicks: number[] = [];
    const yTicks: number[] = [];
    for (let k = Math.ceil(box.x0 / xStep); k * xStep <= box.x1; k++) {
      xTicks.push(k * xStep);
    }
    for (let k = Math.ceil(box.y0 / yStep); k * yStep <= box.y1; k++) {
      yTicks.push(k * yStep);
    }
    ctx.strokeStyle = fg;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.1;
    ctx.beginPath();
    for (const x of xTicks) {
      ctx.moveTo(Math.round(sx(x)) + 0.5, 0);
      ctx.lineTo(Math.round(sx(x)) + 0.5, height);
    }
    for (const y of yTicks) {
      ctx.moveTo(0, Math.round(sy(y)) + 0.5);
      ctx.lineTo(width, Math.round(sy(y)) + 0.5);
    }
    ctx.stroke();
    ctx.globalAlpha = 0.55;
    ctx.beginPath();
    const ax = Math.round(sx(0)) + 0.5;
    const ay = Math.round(sy(0)) + 0.5;
    ctx.moveTo(ax, 0);
    ctx.lineTo(ax, height);
    ctx.moveTo(0, ay);
    ctx.lineTo(width, ay);
    ctx.stroke();
    ctx.globalAlpha = 0.7;
    ctx.fillStyle = fg;
    const labelY = Math.min(Math.max(ay + 3, 2), height - 15);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const x of xTicks) {
      if (Math.abs(x) > xStep / 2) {
        ctx.fillText(formatNumber(x, xStep), sx(x), labelY);
      }
    }
    const labelX = Math.min(Math.max(ax + 4, 2), width - 40);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (const y of yTicks) {
      if (Math.abs(y) > yStep / 2) {
        ctx.fillText(formatNumber(y, yStep), labelX, sy(y));
      }
    }
    ctx.globalAlpha = 1;

    // Curves: a jump of more than the canvas height whose midpoint doesn't lie between the two ends is
    // a pole (tan), not a steep curve: the line breaks there.
    const colors = COLORS[isDark() ? 'dark' : 'light'];
    const n = Math.ceil(width * SAMPLES_PER_PX);
    const clampY = (y: number) => Math.min(Math.max(sy(y), -height * 4), height * 5);
    ctx.lineWidth = 2.5;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    fns.forEach((fn, i) => {
      if (!fn || this.model.curves[i].hidden) {
        return;
      }
      ctx.strokeStyle = colors[i % colors.length];
      ctx.beginPath();
      let prev: { x: number; y: number } | undefined;
      for (let k = 0; k <= n; k++) {
        const x = box.x0 + ((box.x1 - box.x0) * k) / n;
        const y = fn(x);
        if (!Number.isFinite(y)) {
          prev = undefined;
          continue;
        }
        if (prev && Math.abs(sy(y) - sy(prev.y)) > height) {
          const mid = fn((x + prev.x) / 2);
          if (!(mid >= Math.min(y, prev.y) && mid <= Math.max(y, prev.y))) {
            prev = undefined;
          }
        }
        if (prev) {
          ctx.lineTo(sx(x), clampY(y));
        } else {
          ctx.moveTo(sx(x), clampY(y));
        }
        prev = { x, y };
      }
      ctx.stroke();
    });

    // The point under the pointer.
    const hover = this.hover;
    const y = hover && fns[hover.curve]?.(hover.x);
    if (hover && y !== undefined && Number.isFinite(y)) {
      const [px, py] = [sx(hover.x), sy(y)];
      ctx.fillStyle = colors[hover.curve % colors.length];
      ctx.beginPath();
      ctx.arc(px, py, 4.5, 0, 2 * Math.PI);
      ctx.fill();
      const label = `(${formatNumber(Number(hover.x.toPrecision(4)))}, ${formatNumber(Number(y.toPrecision(4)))})`;
      ctx.font = `12px ${style.fontFamily}`;
      const w = ctx.measureText(label).width + 10;
      const lx = Math.min(Math.max(px + 8, 2), width - w - 2);
      const ly = py - 26 < 2 ? py + 8 : py - 26;
      ctx.fillStyle = style.backgroundColor;
      ctx.globalAlpha = 0.9;
      ctx.fillRect(lx, ly, w, 18);
      ctx.globalAlpha = 1;
      ctx.fillStyle = fg;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, lx + 5, ly + 9);
    }
  }

  // Desmos-like expression list: one row per line of the source, rendered with KaTeX; clicking a row
  // edits its text (the plot follows while typing), sliders sit under their rows, and the empty row at
  // the end takes a new expression.
  private renderInfo(): void {
    const colors = COLORS[isDark() ? 'dark' : 'light'];
    this.rows.clear();
    this.info.replaceChildren();
    (this.node.attrs.value as string).split('\n').forEach((text, line) => {
      if (text.trim()) {
        this.renderRow(line, text.trim(), colors);
      }
    });
    this.renderRow(-1, '', colors);
    const focus = this.focusLine;
    this.focusLine = undefined;
    if (focus !== undefined) {
      this.startEdit(focus);
    }
  }

  // `line` -1: the row for a new expression.
  private renderRow(line: number, text: string, colors: string[]): void {
    const { curves, problems } = this.model;
    const el = this.info.appendChild(document.createElement('div'));
    el.className = line === -1 ? 'mdlive-plot-row mdlive-plot-new' : 'mdlive-plot-row';
    const gutter = el.appendChild(document.createElement('div'));
    gutter.className = 'mdlive-plot-gutter';
    if (line !== -1) {
      gutter.classList.add('mdlive-plot-handle');
      gutter.title = 'Drag to reorder (or Alt+↑/↓ while editing)';
      gutter.addEventListener('pointerdown', (e) => this.dragRow(e, line, el));
    } else {
      // The new row's + sits in the gutter, where the other rows have their dot.
      gutter.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.startEdit(-1);
      });
    }
    const curve = curves.findIndex((c) => c.line === line && c.compiled);
    if (curve >= 0) {
      const dot = gutter.appendChild(document.createElement('span'));
      dot.className = curves[curve].hidden ? 'mdlive-plot-dot hidden' : 'mdlive-plot-dot';
      dot.style.setProperty('--dot', colors[curve % colors.length]);
      gutter.title = `Click to ${curves[curve].hidden ? 'show' : 'hide'}, drag to reorder (or Alt+↑/↓ while editing)`;
      el.classList.toggle('mdlive-plot-hidden', curves[curve].hidden);
    }
    const main = el.appendChild(document.createElement('div'));
    main.className = 'mdlive-plot-main';
    const math = main.appendChild(document.createElement('div'));
    math.className = 'mdlive-plot-math';
    // Editable text instead of an <input>: the formula colors (texHighlight.ts) need text nodes.
    const input = main.appendChild(document.createElement('div'));
    input.className = 'mdlive-plot-input';
    input.contentEditable = 'plaintext-only';
    input.spellcheck = false;
    if (line === -1) {
      input.dataset.placeholder = 'f(x) = …   a = 1 [0, 5]   x = [-10, 10]';
    }
    this.rows.set(line, { el, math, input });
    this.renderMath(line, splitHidden(text).text);
    // pointerdown, not click: committing the row being edited rebuilds the list before a click arrives.
    math.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.startEdit(line);
    });
    input.addEventListener('focus', () => this.editing?.input !== input && this.startEdit(line));
    input.addEventListener('input', () => this.preview(input.textContent ?? ''));
    input.addEventListener('keydown', (e) => this.onKey(e));
    input.addEventListener('blur', () => this.editing?.input === input && this.commitRow());
    if (line === -1) {
      return;
    }
    if (this.model.sliders.some((s) => s.line === line)) {
      this.renderSlider(main, line);
    }
    const problem = problems.find((p) => p.line === line);
    if (problem) {
      const error = main.appendChild(document.createElement('div'));
      error.className = 'mdlive-plot-error';
      error.textContent = problem.message;
    }
    const free = this.freeNamesOf(line);
    if (free.length) {
      const add = main.appendChild(document.createElement('div'));
      add.className = 'mdlive-plot-add';
      add.append('add slider:');
      for (const name of [...free, ...(free.length > 1 ? ['all'] : [])]) {
        const button = add.appendChild(document.createElement('button'));
        button.innerHTML = name === 'all' ? 'all' : katex.renderToString(name, { throwOnError: false });
        button.addEventListener('click', () => {
          const source = (this.node.attrs.value as string).replace(/\n+$/, '');
          this.write([source, ...(name === 'all' ? free : [name]).map(NEW_SLIDER)].join('\n'), true);
        });
      }
    }
    const remove = el.appendChild(document.createElement('button'));
    remove.className = 'mdlive-plot-delete';
    remove.textContent = '×';
    remove.title = 'Delete';
    remove.addEventListener('click', () => {
      this.editing = undefined;
      const lines = (this.node.attrs.value as string).split('\n');
      lines.splice(line, 1);
      this.write(lines.join('\n').replace(/\n+$/, ''), true);
    });
  }

  private renderMath(line: number, text: string): void {
    const math = this.rows.get(line)?.math;
    if (!math) {
      return;
    }
    const slider = this.model.sliders.find((s) => s.line === line);
    if (text.startsWith('%') || text.startsWith('//')) {
      math.textContent = text;
      math.classList.add('mdlive-plot-comment');
    } else if (slider && !this.editing) {
      math.innerHTML = tex(`${slider.name} = ${formatNumber(slider.value, sliderStep(slider))}`, this.model.words);
    } else {
      math.innerHTML = text ? tex(text, this.model.words) : '';
    }
  }

  // Variables a curve or constant uses that nothing defines.
  private freeNamesOf(line: number): string[] {
    const item = [...this.model.curves, ...this.model.constants].find((i) => i.line === line);
    const free = new Set(freeNames(this.model));
    return [...(item?.compiled?.names ?? [])].filter((name) => free.has(name) && !('param' in item! && item.param === name));
  }

  // Lines in display order, then the new row.
  private order(): number[] {
    const lines = (this.node.attrs.value as string).split('\n');
    return [...lines.flatMap((text, line) => (text.trim() ? [line] : [])), -1];
  }

  private startEdit(line: number): void {
    if (this.editing?.line === line) {
      return;
    }
    if (this.editing) {
      // Commits the current row first; the list is rebuilt and `line` focused afterwards.
      this.commitRow(line);
      return;
    }
    const row = this.rows.get(line);
    if (!row) {
      return;
    }
    // The `% hidden` marker isn't part of the text being edited; it is added back when stored.
    const { text, hidden } = splitHidden(line === -1 ? '' : (this.node.attrs.value as string).split('\n')[line].trim());
    row.el.classList.add('editing');
    row.input.textContent = text;
    this.editing = { line, input: row.input, original: text, hidden };
    row.input.focus();
    window.getSelection()!.selectAllChildren(row.input);
    window.getSelection()!.collapseToEnd();
  }

  // The plot and the row's rendering follow the text being typed (not stored yet).
  private preview(value: string): void {
    const editing = this.editing;
    if (!editing) {
      return;
    }
    const lines = (this.node.attrs.value as string).split('\n');
    if (editing.line === -1) {
      lines.push(value);
    } else {
      lines[editing.line] = withHidden(value, editing.hidden);
    }
    this.apply(lines.join('\n'), false);
    this.renderMath(editing.line, value.trim());
  }

  private onKey(e: KeyboardEvent): void {
    const editing = this.editing;
    if (!editing || e.isComposing) {
      return;
    }
    // Brackets like in the formula input (Alt allowed: `{` is Alt+8 on German Macs); the edit fires
    // `input`, which redraws.
    if (!e.metaKey && !e.ctrlKey && autoPair(e.key)) {
      e.preventDefault();
      return;
    }
    const order = this.order();
    const i = order.indexOf(editing.line);
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      // Moves the row (with the text being typed) and keeps editing it.
      e.preventDefault();
      const before = e.key === 'ArrowUp' ? order[i - 1] : order[i + 1] === -1 ? undefined : (order[i + 2] ?? -1);
      if (editing.line === -1 || before === undefined) {
        return;
      }
      const lines = (this.node.attrs.value as string).split('\n');
      lines[editing.line] = withHidden(editing.input.textContent ?? '', editing.hidden);
      const { source, at } = moveLine(lines, editing.line, before);
      this.editing = undefined;
      this.focusLine = at;
      this.write(source, true);
      return;
    }
    if (e.key === 'Enter' || e.key === 'ArrowDown') {
      e.preventDefault();
      this.commitRow(order[i + 1] ?? -1);
    } else if (e.key === 'ArrowUp' && i > 0) {
      e.preventDefault();
      this.commitRow(order[i - 1]);
    } else if (e.key === 'Backspace' && !editing.input.textContent && i > 0) {
      e.preventDefault();
      this.commitRow(order[i - 1]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      editing.input.textContent = editing.original;
      this.commitRow();
      this.view.focus();
    }
  }

  // Stores the edited row (an emptied row is deleted) and edits `target` next (line in the old text).
  private commitRow(target?: number): void {
    const editing = this.editing;
    if (!editing) {
      return;
    }
    this.editing = undefined;
    const source = this.node.attrs.value as string;
    const value = (editing.input.textContent ?? '').replace(/\s*\n\s*/g, ' ').trim();
    let lines = source.split('\n');
    if (editing.line === -1) {
      if (value) {
        const trimmed = source.replace(/\n+$/, '');
        lines = trimmed ? [...trimmed.split('\n'), value] : [value];
      }
    } else if (!value) {
      lines.splice(editing.line, 1);
      if (target !== undefined && target > editing.line) {
        target--;
      }
    } else {
      lines[editing.line] = withHidden(value, editing.hidden);
    }
    const next = lines.join('\n').replace(/\n+$/, '');
    if (next !== source.replace(/\n+$/, '')) {
      // A new or changed curve (anything but a slider): fit the view to all curves again, like ⟲.
      if (value && !parsePlot(value).sliders.length) {
        this.userBox = false;
        this.box = undefined;
      }
      this.focusLine = target;
      this.write(next, true);
    } else {
      this.apply(source, true);
      if (target !== undefined) {
        this.startEdit(target);
      }
    }
  }

  // Dragging a row by its gutter: the other rows make room while it moves (positions measured once at
  // the start). A click without moving toggles a curve's visibility.
  private dragRow(e: PointerEvent, line: number, el: HTMLElement): void {
    if (e.button !== 0) {
      return;
    }
    e.preventDefault();
    if (this.editing) {
      this.commitRow();
      return;
    }
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const rows = [...this.rows.entries()].filter(([l]) => l !== -1).map(([l, r]) => ({ line: l, el: r.el, rect: r.el.getBoundingClientRect() }));
    const from = rows.findIndex((r) => r.line === line);
    const height = rows[from].rect.height;
    const center = rows[from].rect.top + height / 2;
    let to = from;
    let moved = false;
    el.classList.add('dragging');
    this.info.classList.add('sorting');
    const move = (ev: PointerEvent) => {
      const dy = ev.clientY - startY;
      moved ||= Math.abs(dy) > 3;
      el.style.transform = `translateY(${dy}px)`;
      // The new index: how many other rows' centers lie above the dragged row's center.
      to = rows.filter((r, i) => i !== from && r.rect.top + r.rect.height / 2 < center + dy).length;
      rows.forEach((r, i) => {
        if (i !== from) {
          const shift = i > from && i <= to ? -height : i < from && i >= to ? height : 0;
          r.el.style.transform = shift ? `translateY(${shift}px)` : '';
        }
      });
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      this.info.classList.remove('sorting');
      el.classList.remove('dragging');
      for (const r of rows) {
        r.el.style.transform = '';
      }
      const lines = (this.node.attrs.value as string).split('\n');
      if (!moved) {
        this.toggleHidden(line);
      } else if (to !== from) {
        const others = rows.filter((_, i) => i !== from);
        this.write(moveLine(lines, line, others[to]?.line ?? -1).source, true);
      }
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end, { once: true });
    handle.addEventListener('pointercancel', end, { once: true });
  }

  private toggleHidden(line: number): void {
    if (!this.model.curves.some((c) => c.line === line)) {
      return;
    }
    const lines = (this.node.attrs.value as string).split('\n');
    const { text, hidden } = splitHidden(lines[line].trim());
    lines[line] = withHidden(text, !hidden);
    this.write(lines.join('\n'), true);
  }

  private renderSlider(main: HTMLElement, line: number): void {
    const slider = () => this.model.sliders.find((s) => s.line === line)!;
    const s = slider();
    const div = main.appendChild(document.createElement('div'));
    div.className = 'mdlive-plot-slider';
    const input = (className: string, value: string) => {
      const el = div.appendChild(document.createElement('input'));
      el.className = className;
      el.value = value;
      el.spellcheck = false;
      return el;
    };
    const min = input('mdlive-plot-bound', formatNumber(s.min));
    const range = input('mdlive-plot-range', '');
    const max = input('mdlive-plot-bound', formatNumber(s.max));
    range.type = 'range';
    const setRange = () => {
      const cur = slider();
      range.min = String(cur.min);
      range.max = String(cur.max);
      range.step = String(sliderStep(cur));
      range.value = String(cur.value);
    };
    setRange();
    range.addEventListener('input', () => {
      slider().value = Number(range.value);
      this.renderMath(line, '');
      this.fitY = true;
      this.draw();
    });
    range.addEventListener('change', () => this.writeSlider(line));
    for (const [bound, key] of [
      [min, 'min'],
      [max, 'max'],
    ] as const) {
      bound.addEventListener('change', () => {
        const cur = slider();
        const v = Number(bound.value.replace(',', '.'));
        if (bound.value.trim() && Number.isFinite(v) && (key === 'min' ? v < cur.max : v > cur.min)) {
          cur[key] = v;
          cur.value = Math.min(Math.max(cur.value, cur.min), cur.max);
          setRange();
          this.renderMath(line, '');
          this.writeSlider(line);
          this.draw();
        }
        bound.value = formatNumber(cur[key]);
      });
      bound.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          bound.blur();
        }
      });
    }
  }

  private writeSlider(line: number): void {
    const slider = this.model.sliders.find((s) => s.line === line)!;
    const lines = (this.node.attrs.value as string).split('\n');
    lines[line] = sliderLine(slider);
    this.write(lines.join('\n'), false);
  }

  private write(source: string, rebuild: boolean): void {
    const pos = this.getPos();
    if (pos === undefined || source === this.node.attrs.value) {
      return;
    }
    this.written = { source, rebuild };
    this.view.dispatch(this.view.state.tr.setNodeAttribute(pos, 'value', source));
  }

  // The whole source as text (✎).
  private edit(): void {
    if (this.area) {
      return;
    }
    this.editing = undefined;
    const source = this.node.attrs.value as string;
    const area = document.createElement('textarea');
    this.area = area;
    area.className = 'mdlive-plot-source';
    area.value = source;
    area.rows = Math.max(3, source.split('\n').length + 1);
    area.spellcheck = false;
    area.placeholder = 'f(x) = a \\sin(b x)\na = 1 [0, 5]\nx = [-10, 10]';
    // The plot follows while typing.
    area.addEventListener('input', () => {
      area.rows = Math.max(3, area.value.split('\n').length + 1);
      this.apply(area.value, false);
    });
    area.addEventListener('blur', () => this.commit(area, false));
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        area.value = source;
      }
      if (e.key === 'Escape' || (e.key === 'Enter' && e.metaKey)) {
        e.preventDefault();
        this.commit(area, true);
      }
    });
    this.info.replaceChildren(area);
    area.focus();
  }

  // `keyboard`: Cmd+Enter/Escape, the cursor goes behind the plot.
  private commit(area: HTMLTextAreaElement, keyboard: boolean): void {
    if (this.area !== area) {
      return;
    }
    this.area = undefined;
    const pos = this.getPos();
    if (pos === undefined) {
      return;
    }
    const value = area.value.replace(/\s+$/, '');
    const tr = this.view.state.tr;
    if (!value.trim()) {
      tr.delete(pos, pos + this.node.nodeSize);
    } else if (value !== this.node.attrs.value) {
      tr.setNodeAttribute(pos, 'value', value);
    }
    if (keyboard) {
      tr.setSelection(TextSelection.near(tr.doc.resolve(tr.mapping.map(pos + this.node.nodeSize))));
    }
    this.view.dispatch(tr);
    if (value.trim()) {
      this.apply(this.node.attrs.value, true);
    }
    if (keyboard) {
      this.view.focus();
    }
  }

  private applyWidth(): void {
    const width = this.node.attrs.width as number;
    this.dom.style.width = width > 0 ? `${width}px` : '';
    this.dom.classList.toggle('sized', width > 0);
  }

  // The widest the plot may get, from its left edge: in a note up to the window's right margin (also
  // inside list items, past the text column), elsewhere (PDF cards) up to the editor's content edge.
  private maxWidth(): number {
    const left = this.dom.getBoundingClientRect().left;
    const editor = this.dom.closest('#editor');
    if (editor) {
      return Math.min(editor.getBoundingClientRect().right - 40 - left, 1600);
    }
    const root = this.dom.closest('.ProseMirror')!;
    return root.getBoundingClientRect().right - parseFloat(getComputedStyle(root).paddingRight) - left;
  }

  private startResize(e: PointerEvent, direction: number): void {
    if (e.button !== 0) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = this.dom.getBoundingClientRect().width;
    const maxWidth = this.maxWidth();
    let width = Math.round(startWidth);
    this.dom.classList.add('resizing');
    this.sizeLabel.textContent = `${width} px`;
    const move = (ev: PointerEvent) => {
      width = Math.round(Math.min(maxWidth, Math.max(MIN_WIDTH, startWidth + direction * (ev.clientX - startX))));
      this.dom.style.width = `${width}px`;
      this.sizeLabel.textContent = `${width} px`;
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      this.dom.classList.remove('resizing');
      if (width !== Math.round(startWidth)) {
        this.setWidth(width);
      } else {
        this.applyWidth();
      }
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end, { once: true });
    handle.addEventListener('pointercancel', end, { once: true });
  }

  private setWidth(width: number): void {
    const pos = this.getPos();
    if (pos !== undefined && width !== this.node.attrs.width) {
      this.view.dispatch(this.view.state.tr.setNodeAttribute(pos, 'width', width));
    }
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) {
      return false;
    }
    const value = node.attrs.value as string;
    const changed = value !== this.node.attrs.value;
    const resized = node.attrs.width !== this.node.attrs.width;
    this.node = node;
    if (resized) {
      this.applyWidth();
    }
    if (changed && !this.area) {
      const own = this.written?.source === value;
      this.apply(value, !own || this.written!.rebuild);
    }
    this.written = undefined;
    return true;
  }

  stopEvent(e: Event): boolean {
    return !!(e.target as Element).closest?.('canvas, input, textarea, button, .mdlive-plot-info, .mdlive-plot-resize');
  }

  // ProseMirror's default makes a selected node draggable, so dragging a slider moved the whole block.
  selectNode(): void {
    this.dom.classList.add('ProseMirror-selectednode');
  }

  deselectNode(): void {
    this.dom.classList.remove('ProseMirror-selectednode');
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.resize.disconnect();
    live.delete(this);
    if (activePlot === this) {
      activePlot = undefined;
    }
  }
}

const plotView = $view(plotSchema.node, () => (node, view, getPos) => new PlotView(node, view, getPos));

export const plot = [plotSchema, plotView, plotCodeBlocks].flat();
