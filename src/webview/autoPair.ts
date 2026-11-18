export const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
// Commands taking two arguments: `{` after them inserts both groups.
const TWO_ARGS = /\\(?:[dtc]?frac|[dt]?binom|overset|underset|stackrel)$/;

// Code-editor-style brackets in formula inputs (Crepe's formula input, a bare ProseMirror view, and
// the rows of plots):
// an opening bracket also inserts its closing one (`\{` → `\{\}`) or wraps the selection, typing a
// closing bracket in front of the same one steps over it, Backspace inside an empty pair deletes both.
// Edits go through execCommand so ProseMirror picks them up from the DOM. Returns true if handled.
export function autoPair(key: string): boolean {
  const sel = window.getSelection();
  if (!sel?.focusNode) {
    return false;
  }
  const text = sel.focusNode.nodeType === Node.TEXT_NODE ? (sel.focusNode.textContent ?? '') : '';
  const before = text[sel.focusOffset - 1];
  const after = text[sel.focusOffset];
  if (!sel.isCollapsed) {
    if (!PAIRS[key]) {
      return false;
    }
    document.execCommand('insertText', false, key + sel.toString() + PAIRS[key]);
    return true;
  }
  if (PAIRS[key] && (after === undefined || ' )]}'.includes(after))) {
    const twoArgs = key === '{' && TWO_ARGS.test(text.slice(0, sel.focusOffset));
    const close = before === '\\' && key === '{' ? '\\}' : twoArgs ? '}{}' : PAIRS[key];
    document.execCommand('insertText', false, key + close);
    for (let i = 0; i < close.length; i++) {
      sel.modify('move', 'backward', 'character');
    }
    return true;
  }
  if (Object.values(PAIRS).includes(key) && after === key) {
    // `}` at the end of `\frac`'s numerator steps on into the denominator.
    const steps = key === '}' && text[sel.focusOffset + 1] === '{' ? 2 : 1;
    for (let i = 0; i < steps; i++) {
      sel.modify('move', 'forward', 'character');
    }
    return true;
  }
  if (key === 'Backspace' && before && PAIRS[before] === after) {
    document.execCommand('forwardDelete');
    document.execCommand('delete');
    return true;
  }
  return false;
}
