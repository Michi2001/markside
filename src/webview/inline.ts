import katex from 'katex';

export const escapeHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function mathHtml(formula: string): string {
  const display = formula.startsWith('$$');
  return katex.renderToString(formula.slice(display ? 2 : 1, display ? -2 : -1), { throwOnError: false });
}

// A line of Claude's Markdown as HTML: math via KaTeX, bold, italics and code; everything else as text.
export function inlineHtml(markdown: string): string {
  return markdown
    .split(/(\$\$[^$]+\$\$|\$[^$\n]+\$|`[^`]+`)/)
    .map((part, i) => {
      if (i % 2 === 0) {
        return escapeHtml(part)
          .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
          .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
      }
      if (part.startsWith('`')) {
        return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      }
      return mathHtml(part);
    })
    .join('');
}
