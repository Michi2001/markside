import * as esbuild from 'esbuild';
import { cpSync, readFileSync } from 'fs';

const watch = process.argv.includes('--watch');

// Crepe hides its slash menu in list items; tables, plots, images, … may go there too (listImages.ts).
const LIST_CHECK = '|| isInList(view2.state.selection)';
const crepeSlashInLists = {
  name: 'crepe-slash-in-lists',
  setup(build) {
    build.onLoad({ filter: /@milkdown[\\/]crepe[\\/]lib[\\/]esm[\\/]index\.js$/ }, (args) => {
      const source = readFileSync(args.path, 'utf8');
      if (!source.includes(LIST_CHECK)) {
        throw new Error('crepe-slash-in-lists: Crepe changed, update the patch in esbuild.mjs');
      }
      return { contents: source.replace(LIST_CHECK, ''), loader: 'js' };
    });
  },
};

const configs = [
  {
    entryPoints: ['src/extension.ts'],
    bundle: true,
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    sourcemap: true,
  },
  {
    entryPoints: ['src/webview/main.ts'],
    bundle: true,
    outfile: 'dist/webview.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    minify: !watch,
    sourcemap: watch,
    loader: { '.woff': 'file', '.woff2': 'file', '.ttf': 'file' },
    assetNames: 'assets/[name]-[hash]',
    plugins: [crepeSlashInLists],
  },
  {
    // PDF view with notes (src/pdfEditor.ts).
    entryPoints: ['src/webview/pdf/main.ts'],
    bundle: true,
    outfile: 'dist/pdf.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    minify: !watch,
    sourcemap: watch,
    loader: { '.woff': 'file', '.woff2': 'file', '.ttf': 'file' },
    assetNames: 'assets/[name]-[hash]',
    plugins: [crepeSlashInLists],
  },
  {
    // Mermaid, loaded on demand by src/webview/mermaid.ts (both webviews).
    entryPoints: ['src/webview/mermaidBundle.ts'],
    bundle: true,
    outfile: 'dist/mermaid.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    minify: !watch,
  },
  {
    // Drawing page for the iPad, served by src/drawingServer.ts.
    entryPoints: ['src/ipad/main.ts'],
    bundle: true,
    outfile: 'dist/ipad.js',
    platform: 'browser',
    format: 'iife',
    target: 'safari16',
    minify: !watch,
  },
];

// pdf.js loads its worker, CMaps, standard fonts and image decoders at runtime.
const pdfjs = 'node_modules/pdfjs-dist';
cpSync(`${pdfjs}/build/pdf.worker.min.mjs`, 'dist/pdf.worker.min.mjs');
for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
  cpSync(`${pdfjs}/${dir}`, `dist/pdfjs/${dir}`, { recursive: true });
}

if (watch) {
  for (const config of configs) {
    const ctx = await esbuild.context(config);
    await ctx.watch();
  }
  console.log('Watching...');
} else {
  await Promise.all(configs.map((config) => esbuild.build(config)));
}
