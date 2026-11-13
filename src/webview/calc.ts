// Evaluates simple arithmetic written in LaTeX (`\frac{1}{2} + 3^2 \cdot \sqrt{4}`), for typing `=` at
// the end of a formula. Anything else (variables, unknown commands) returns undefined.

const FUNCS: Record<string, (x: number) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  arcsin: Math.asin,
  arccos: Math.acos,
  arctan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  ln: Math.log,
  log: Math.log10,
  exp: Math.exp,
};
const OPERATORS: Record<string, string> = { cdot: '*', times: '*', ast: '*', div: '/' };
const IGNORED = new Set(['left', 'right', 'big', 'Big', 'bigg', 'Bigg', ',', ';', '!', ':', ' ', 'quad', 'qquad']);
const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

function tokenize(src: string): string[] | undefined {
  const tokens: string[] = [];
  let i = 0;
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
      } else if (!IGNORED.has(name)) {
        tokens.push('\\' + name);
      }
    } else if (/[\d.]/.test(c)) {
      // A single-character argument: `2^34` = 2³·4, `\frac12` = ½.
      const prev = tokens[tokens.length - 1];
      const single = prev === '^' || prev === '\\frac' || (/^\d$/.test(prev ?? '') && tokens[tokens.length - 2] === '\\frac');
      const num = single ? c : /^\d*\.?\d*/.exec(src.slice(i))![0];
      if (num === '.') {
        return undefined;
      }
      tokens.push(num);
      i += num.length;
    } else if ('+-*/^!()[]{}e'.includes(c)) {
      tokens.push(c);
      i++;
    } else {
      return undefined;
    }
  }
  return tokens;
}

export function evaluateLatex(src: string): number | undefined {
  const tokens = tokenize(src.replace(/\\(d|t)frac/g, '\\frac'));
  if (!tokens || tokens.length < 2) {
    return undefined;
  }
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const fail = (): never => {
    throw new Error('not arithmetic');
  };
  const expect = (t: string): void => {
    if (tokens[pos++] !== t) {
      fail();
    }
  };
  const startsPrimary = (t: string | undefined): boolean =>
    t !== undefined && (/^[\d.]/.test(t) || t in OPEN || t === 'e' || (t.startsWith('\\') && t !== '\\}'));

  const expr = (): number => {
    let v = term();
    while (peek() === '+' || peek() === '-') {
      v = tokens[pos++] === '+' ? v + term() : v - term();
    }
    return v;
  };
  const term = (): number => {
    let v = unary();
    for (;;) {
      if (peek() === '*' || peek() === '/') {
        v = tokens[pos++] === '*' ? v * unary() : v / unary();
      } else if (startsPrimary(peek())) {
        v *= power();
      } else {
        return v;
      }
    }
  };
  const unary = (): number => {
    if (peek() === '-' || peek() === '+') {
      return tokens[pos++] === '-' ? -unary() : unary();
    }
    return power();
  };
  const power = (): number => {
    const base = postfix();
    if (peek() === '^') {
      pos++;
      return base ** unary();
    }
    return base;
  };
  const postfix = (): number => {
    let v = primary();
    while (peek() === '!') {
      pos++;
      if (!Number.isInteger(v) || v < 0 || v > 170) {
        fail();
      }
      let f = 1;
      for (let k = 2; k <= v; k++) {
        f *= k;
      }
      v = f;
    }
    return v;
  };
  const primary = (): number => {
    const t = tokens[pos++];
    if (t === undefined) {
      return fail();
    }
    if (/^[\d.]/.test(t)) {
      return Number(t);
    }
    if (t in OPEN) {
      const v = expr();
      expect(OPEN[t]);
      return v;
    }
    if (t === 'e') {
      return Math.E;
    }
    if (t === '\\pi') {
      return Math.PI;
    }
    if (t === '\\frac') {
      return primary() / primary();
    }
    if (t === '\\sqrt') {
      let n = 2;
      if (peek() === '[') {
        pos++;
        n = expr();
        expect(']');
      }
      return primary() ** (1 / n);
    }
    const func = FUNCS[t.slice(1)];
    if (func) {
      return func(power());
    }
    return fail();
  };

  try {
    const v = expr();
    return pos === tokens.length && Number.isFinite(v) ? v : undefined;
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
