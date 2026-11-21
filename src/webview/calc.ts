// Compiles math written in LaTeX (`a\sin(bx) + \frac{1}{2}`) or plain (`a*sin(b*x)`) into a function
// of its variables: `=` at the end of a formula (no variables, `evaluateLatex`) and plots (plot.ts).
// Variables are single letters (`ax` = a·x), optionally with a subscript (`a_1`), or Greek letters;
// longer names (`SigMult`, `rate`) only when defined (`words`), as a whole word.

export type Env = { vars: Record<string, number>; funcs: Record<string, (v: number) => number> };
export type Compiled = {
  run: (env: Env) => number;
  // Variables used (canonical names, see `canonicalName`) and functions called.
  names: Set<string>;
  calls: Set<string>;
};
type Run = (env: Env) => number;

const FUNCS: Record<string, (x: number) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  cot: (x) => 1 / Math.tan(x),
  sec: (x) => 1 / Math.cos(x),
  csc: (x) => 1 / Math.sin(x),
  arcsin: Math.asin,
  arccos: Math.acos,
  arctan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  ln: Math.log,
  log: Math.log10,
  exp: Math.exp,
  abs: Math.abs,
  floor: Math.floor,
  ceil: Math.ceil,
  sgn: Math.sign,
  sign: Math.sign,
};
// Words recognized without a backslash (plain syntax), longest first so `sinh` beats `sin`.
// Functions of any number of arguments: `\max(a, b, c)`.
const LIST_FUNCS: Record<string, (...v: number[]) => number> = { max: Math.max, min: Math.min };
const WORDS = [...Object.keys(FUNCS), ...Object.keys(LIST_FUNCS), 'sqrt', 'pi'].sort((a, b) => b.length - a.length);
const GREEK = new Set(
  'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi rho sigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Sigma Phi Psi Omega'.split(' '),
);
const OPERATORS: Record<string, string> = { cdot: '*', times: '*', ast: '*', div: '/', lvert: '|', rvert: '|', vert: '|', mid: '|' };
const IGNORED = new Set(['left', 'right', 'big', 'Big', 'bigg', 'Bigg', ',', ';', '!', ':', ' ', 'quad', 'qquad', 'displaystyle']);
const UNICODE: Record<string, string> = { '·': '*', '×': '*', '−': '-', '÷': '/', π: '\\pi' };
const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

// `a_{1}` and `a_1` are the same variable (subscripts may hold `,` and `.`: `v_{1,0}`, spaces dropped); written back as `a_1`, longer subscripts in braces.
export function canonicalName(base: string, sub?: string): string {
  if (sub === undefined) {
    return base;
  }
  return sub.length === 1 ? `${base}_${sub}` : `${base}_{${sub}}`;
}

// Variables become `@name` tokens, functions and constants `\name` (also when written without backslash).
// `words`: defined multi-letter names, longest first.
function tokenize(src: string, words: string[] = []): string[] {
  const tokens: string[] = [];
  let i = 0;
  // An optional subscript after a variable: `_1`, `_{12}`.
  const subscript = (): string | undefined => {
    const match = /^_(?:\{([\w\s,.]+)\}|(\w))/.exec(src.slice(i));
    if (!match) {
      return undefined;
    }
    i += match[0].length;
    return match[1]?.replace(/\s+/g, '') ?? match[2];
  };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === '\\') {
      const name = /^\\([a-zA-Z]+|.)/.exec(src.slice(i))![1];
      i += name.length + 1;
      if (name === '{' || name === '}') {
        tokens.push(name);
      } else if (OPERATORS[name]) {
        tokens.push(OPERATORS[name]);
      } else if (name === 'operatorname' || name === 'mathrm') {
        const word = /^\s*\{\s*([a-zA-Z]+)\s*\}/.exec(src.slice(i));
        if (!word) {
          throw new Error(`\\${name} needs {name}`);
        }
        i += word[0].length;
        tokens.push(words.includes(word[1]) ? '@' + canonicalName(word[1], subscript()) : word[1] === 'e' ? 'e' : '\\' + word[1]);
      } else if (GREEK.has(name)) {
        tokens.push('@' + canonicalName('\\' + name, subscript()));
      } else if (!IGNORED.has(name)) {
        tokens.push('\\' + name);
      }
    } else if (/[\d.]/.test(c)) {
      // A single-character argument: `2^34` = 2³·4, `\frac12` = ½.
      const prev = tokens[tokens.length - 1];
      const single = prev === '^' || prev === '\\frac' || (/^\d$/.test(prev ?? '') && tokens[tokens.length - 2] === '\\frac');
      const num = single ? c : /^\d*\.?\d*/.exec(src.slice(i))![0];
      if (num === '.') {
        throw new Error('Unexpected "."');
      }
      tokens.push(num);
      i += num.length;
    } else if (/[a-zA-Z]/.test(c)) {
      const own = words.find((w) => src.startsWith(w, i) && !/[a-zA-Z]/.test(src[i + w.length] ?? ''));
      const word = WORDS.find((w) => src.startsWith(w, i));
      if (own) {
        i += own.length;
        tokens.push('@' + canonicalName(own, subscript()));
      } else if (word) {
        tokens.push('\\' + word);
        i += word.length;
      } else if (c === 'e' && src[i + 1] !== '_') {
        tokens.push('e');
        i++;
      } else {
        i++;
        tokens.push('@' + canonicalName(c, subscript()));
      }
    } else if (UNICODE[c]) {
      tokens.push(UNICODE[c]);
      i++;
    } else if ('+-*/^!()[]{}|,'.includes(c)) {
      tokens.push(c);
      i++;
    } else {
      throw new Error(`Unexpected "${c}"`);
    }
  }
  return tokens;
}

// `functions`: names of user functions, called as `f(x)` (otherwise `f(x)` is f·x); `variables`:
// defined variables (only needed for multi-letter names).
export function compile(src: string, functions: Set<string> = new Set(), variables: Set<string> = new Set()): Compiled {
  const tokens = tokenize(src.replace(/\\(d|t)frac/g, '\\frac'), multiLetterNames([...functions, ...variables]));
  const names = new Set<string>();
  const calls = new Set<string>();
  let pos = 0;
  // Inside |…| a bar closes the value instead of starting a new one.
  let absDepth = 0;
  const peek = (): string | undefined => tokens[pos];
  const fail = (message: string): never => {
    throw new Error(message);
  };
  const expect = (t: string): void => {
    const got = tokens[pos++];
    if (got !== t) {
      fail(got === undefined ? `Missing "${t}"` : `Expected "${t}" instead of "${got.replace(/^@/, '')}"`);
    }
  };
  const isFunc = (t: string | undefined): boolean => t !== undefined && (t.slice(1) in FUNCS || t.slice(1) in LIST_FUNCS);
  const startsPrimary = (t: string | undefined): boolean =>
    t !== undefined && (/^[\d.@\\]/.test(t) || t in OPEN || t === 'e' || (t === '|' && absDepth === 0));

  const expr = (): Run => {
    let v = term();
    while (peek() === '+' || peek() === '-') {
      const [a, b] = [v, tokens[pos++] === '+' ? term() : negate(term())];
      v = (env) => a(env) + b(env);
    }
    return v;
  };
  const negate = (r: Run): Run => (env) => -r(env);
  const term = (): Run => {
    let v = unary();
    for (;;) {
      const a = v;
      if (peek() === '*') {
        pos++;
        const b = unary();
        v = (env) => a(env) * b(env);
      } else if (peek() === '/') {
        pos++;
        const b = unary();
        v = (env) => a(env) / b(env);
      } else if (startsPrimary(peek())) {
        const b = power();
        v = (env) => a(env) * b(env);
      } else {
        return v;
      }
    }
  };
  const unary = (): Run => {
    if (peek() === '-' || peek() === '+') {
      return tokens[pos++] === '-' ? negate(unary()) : unary();
    }
    return power();
  };
  const power = (): Run => {
    const base = postfix();
    if (peek() === '^') {
      pos++;
      const exp = unary();
      return (env) => base(env) ** exp(env);
    }
    return base;
  };
  const postfix = (): Run => {
    let v = primary();
    while (peek() === '!') {
      pos++;
      const a = v;
      v = (env) => factorial(a(env));
    }
    return v;
  };
  // The argument of `\sin 2x`: a product without operators, up to the next function.
  const implicitProduct = (): Run => {
    let v = power();
    while (startsPrimary(peek()) && !isFunc(peek())) {
      const [a, b] = [v, power()];
      v = (env) => a(env) * b(env);
    }
    return v;
  };
  const primary = (): Run => {
    const t = tokens[pos++];
    if (t === undefined) {
      return fail('Incomplete expression');
    }
    if (/^[\d.]/.test(t)) {
      const n = Number(t);
      return () => n;
    }
    if (t in OPEN) {
      const v = expr();
      expect(OPEN[t]);
      return v;
    }
    if (t === '|') {
      absDepth++;
      const v = expr();
      expect('|');
      absDepth--;
      return (env) => Math.abs(v(env));
    }
    if (t === 'e') {
      return () => Math.E;
    }
    if (t === '\\pi') {
      return () => Math.PI;
    }
    if (t === '\\frac') {
      const [a, b] = [primary(), primary()];
      return (env) => a(env) / b(env);
    }
    if (t === '\\sqrt') {
      let n: Run = () => 2;
      if (peek() === '[') {
        pos++;
        n = expr();
        expect(']');
      }
      const a = primary();
      return (env) => a(env) ** (1 / n(env));
    }
    if (t.startsWith('@')) {
      const name = t.slice(1);
      if (functions.has(name) && peek() === '(') {
        calls.add(name);
        const arg = primary();
        return (env) => (env.funcs[name] ? env.funcs[name](arg(env)) : NaN);
      }
      names.add(name);
      return (env) => env.vars[name] ?? NaN;
    }
    const listFunc = LIST_FUNCS[t.slice(1)];
    if (listFunc) {
      const open = tokens[pos++];
      if (open !== '(' && open !== '{') {
        return fail(`${t.slice(1)} needs (…)`);
      }
      const args = [expr()];
      while (peek() === ',') {
        pos++;
        args.push(expr());
      }
      expect(OPEN[open]);
      return (env) => listFunc(...args.map((a) => a(env)));
    }
    const func = FUNCS[t.slice(1)];
    if (func) {
      // `\sin^2 x` = (sin x)².
      let exp: Run | undefined;
      if (peek() === '^') {
        pos++;
        exp = primary();
      }
      const arg = peek() === '(' || peek() === '{' ? primary() : implicitProduct();
      return exp ? (env) => func(arg(env)) ** exp(env) : (env) => func(arg(env));
    }
    return fail(`Unknown: ${t}`);
  };

  if (tokens.length === 0) {
    fail('Empty expression');
  }
  const run = expr();
  if (pos < tokens.length) {
    fail(`Unexpected "${tokens[pos].replace(/^@/, '')}"`);
  }
  return { run, names, calls };
}

// The bases of multi-letter names (`SigMult_2` → `SigMult`), longest first.
export function multiLetterNames(names: string[]): string[] {
  const bases = names.map((name) => name.split('_')[0]).filter((base) => /^[a-zA-Z]{2,}$/.test(base));
  return [...new Set(bases)].sort((a, b) => b.length - a.length);
}

function factorial(v: number): number {
  if (!Number.isInteger(v) || v < 0 || v > 170) {
    return NaN;
  }
  let f = 1;
  for (let k = 2; k <= v; k++) {
    f *= k;
  }
  return f;
}

// Plain arithmetic (no variables) or undefined, for typing `=` at the end of a formula.
export function evaluateLatex(src: string): number | undefined {
  try {
    if (tokenize(src).length < 2) {
      return undefined;
    }
    const { run, names, calls } = compile(src);
    const v = names.size || calls.size ? NaN : run({ vars: {}, funcs: {} });
    return Number.isFinite(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

// The result as LaTeX, with `=` if exact to 6 significant digits, else `\approx`.
export function formatResult(v: number): string {
  // Floating point noise like sin(π) = 1.2e-16.
  if (Math.abs(v) < 1e-14) {
    v = 0;
  }
  const rounded = Number(v.toPrecision(6));
  const sign = Math.abs(rounded - v) <= 1e-12 * Math.max(1, Math.abs(v)) ? '=' : '\\approx';
  const [mantissa, exp] = String(rounded).split('e');
  return `${sign} ${exp ? `${mantissa} \\cdot 10^{${Number(exp)}}` : mantissa}`;
}
