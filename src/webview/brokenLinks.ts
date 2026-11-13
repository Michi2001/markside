import type { Node } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import { $prose } from '@milkdown/kit/utils';
import { checkLinks, onFilesChanged } from './host';

// Relative links whose file no longer exists (deleted, or moved outside VS Code) are struck through.
// The extension checks the paths after loading, after edits and whenever files change in VS Code.

const EXTERNAL_OR_ANCHOR = /^([a-z][a-z0-9+.-]*:|\/\/|#)/i;
const CHECK_DELAY_MS = 500;
const key = new PluginKey<Set<string>>('mdlive-broken-links');

// Calls `visit` with every relative link in the document: its text node, position and path without fragment.
function eachLink(doc: Node, visit: (node: Node, pos: number, path: string) => void): void {
  doc.descendants((node, pos) => {
    const href: string | undefined = node.marks.find((mark) => mark.type.name === 'link')?.attrs.href;
    if (node.isText && href && !EXTERNAL_OR_ANCHOR.test(href)) {
      const path = href.split(/[#?]/)[0];
      if (path) {
        visit(node, pos, path);
      }
    }
  });
}

export const brokenLinks = $prose(
  () =>
    new Plugin<Set<string>>({
      key,
      state: {
        init: () => new Set(),
        apply: (tr, missing) => tr.getMeta(key) ?? missing,
      },
      props: {
        decorations(state) {
          const missing = key.getState(state)!;
          if (missing.size === 0) {
            return DecorationSet.empty;
          }
          const decorations: Decoration[] = [];
          eachLink(state.doc, (node, pos, path) => {
            if (missing.has(path)) {
              decorations.push(Decoration.inline(pos, pos + node.nodeSize, { class: 'mdlive-broken-link', title: `File not found: ${decodeURI(path)}` }));
            }
          });
          return DecorationSet.create(state.doc, decorations);
        },
      },
      view(view) {
        let sent = '';
        let timer: ReturnType<typeof setTimeout> | undefined;
        const check = (force: boolean): void => {
          const paths = new Set<string>();
          eachLink(view.state.doc, (_node, _pos, path) => paths.add(path));
          const list = [...paths].sort();
          if (!force && list.join('\n') === sent) {
            return;
          }
          sent = list.join('\n');
          (list.length > 0 ? checkLinks(list) : Promise.resolve([])).then((missing) => {
            if (!view.isDestroyed) {
              view.dispatch(view.state.tr.setMeta(key, new Set(missing)).setMeta('addToHistory', false));
            }
          });
        };
        const unsubscribe = onFilesChanged(() => check(true));
        check(true);
        return {
          update(_view, prevState) {
            if (!view.state.doc.eq(prevState.doc)) {
              clearTimeout(timer);
              timer = setTimeout(() => check(false), CHECK_DELAY_MS);
            }
          },
          destroy() {
            clearTimeout(timer);
            unsubscribe();
          },
        };
      },
    }),
);
