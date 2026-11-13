import * as path from 'path';
import * as vscode from 'vscode';
import type { Fold } from './webview/fold';

// Each note `foo.md` keeps its images in a sibling folder `foo.assets/`, linked relatively.
const ASSETS_SUFFIX = '.assets';
// Relative link to a sibling assets folder: `(foo.assets/123.png`, `"foo.assets/…`, `<foo.assets/…`.
const ASSET_REF = /(?<=[("'<])([^\s/()"'<>]+)\.assets\/([\w.-]+)/g;
// Path of a link in a note: Markdown links and images `](…)`, HTML `href="…"`/`src="…"` (fragment and query excluded).
const LINK_REF = /(?<=\]\(<?|\b(?:href|src)=["'])[^\s)"'<>#?]+/g;
// Web links, other schemes and absolute paths don't depend on the note's location.
const NOT_RELATIVE = /^([a-z][a-z0-9+.-]*:|\/)/i;

// Collapsed headings of the note (view state of the live editor), kept with the images so it moves with the note.
const FOLDS_FILE = '.folds.json';
// Context for a question to Claude about a PDF (Alt+K), rewritten on every question.
const CLAUDE_FILE = '.claude.md';
// Annotations Claude proposes on a question about a bullet (accepted or rejected in the PDF view).
const PROPOSALS_FILE = '.proposals.md';
// Corrections Claude suggests for a PDF's notes and explanations (accepted or dismissed in the PDF view).
const SUGGESTIONS_FILE = '.suggestions.md';
const KEEP_FILES = [FOLDS_FILE, CLAUDE_FILE, PROPOSALS_FILE, SUGGESTIONS_FILE];
// Drawings asked about with Alt+K, as PNG for Claude (`.claude-drawing-1.png`, …), rewritten on every question.
const CLAUDE_DRAWING = /^\.claude-drawing-\d+\.png$/;

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
};

const fs = vscode.workspace.fs;

function noteBase(note: vscode.Uri): string {
  return path.basename(note.path, path.extname(note.path));
}

function assetsDir(note: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(note, '..', noteBase(note) + ASSETS_SUFFIX);
}

function assetsRef(note: vscode.Uri): string {
  return encodeURIComponent(noteBase(note)) + ASSETS_SUFFIX + '/';
}

// The notes file of a PDF: `paper.pdf` → `paper.pdf.md` (images in `paper.pdf.assets/`).
export function notesUri(pdf: vscode.Uri): vscode.Uri {
  return pdf.with({ path: pdf.path + '.md' });
}

// Claude's explanations of a PDF's slides: `paper.pdf` → `paper.pdf.claude.md`.
export function explanationsUri(pdf: vscode.Uri): vscode.Uri {
  return pdf.with({ path: pdf.path + '.claude.md' });
}

function isPdf(uri: vscode.Uri): boolean {
  return uri.path.toLowerCase().endsWith('.pdf');
}

function isNote(uri: vscode.Uri): boolean {
  return uri.path.toLowerCase().endsWith('.md');
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  return fs.stat(uri).then(
    () => true,
    () => false,
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function readText(uri: vscode.Uri): Promise<string> {
  return new TextDecoder().decode(await fs.readFile(uri));
}

// Opens a file linked relatively from a note in the group beside the note's (`column`): the one to the
// left, or from the leftmost group the second one (created if missing). A GitHub-style fragment
// (`#L12`, `#L12-L20`, `#L12C3`) selects those lines.
export function openLinkedFile(note: vscode.Uri, link: string, column = vscode.ViewColumn.One): void {
  const [file, fragment = ''] = link.split('#');
  const target = vscode.Uri.joinPath(note, '..', decodeURI(file.split('?')[0]));
  const lines = /^L(\d+)(?:C\d+)?(?:-L?(\d+))?/.exec(fragment);
  const selection = lines ? new vscode.Range(+lines[1] - 1, 0, lines[2] ? +lines[2] : +lines[1] - 1, 0) : undefined;
  const viewColumn = column === vscode.ViewColumn.One ? vscode.ViewColumn.Two : column - 1;
  vscode.commands.executeCommand('vscode.open', target, { selection, viewColumn });
}

// The workspace folder as a webview URI, so links can show their path from there (empty outside one).
export function workspaceUri(webview: vscode.Webview, dir: vscode.Uri): string {
  const folder = vscode.workspace.getWorkspaceFolder(dir);
  return folder ? webview.asWebviewUri(folder.uri).toString() + '/' : '';
}

// Title of a note: its file name without extension, `_` as spaces (as in the inline title).
export function noteTitle(note: vscode.Uri): string {
  return note.path.split('/').pop()!.replace(/\.[^.]+$/, '').replace(/_/g, ' ');
}

// A pasted or dropped file as a link from the note: `text` is a file URI, an absolute path, a path
// relative to the note's folder or to the workspace ("Copy Relative Path"); a `#L12` fragment is kept.
// The title is the note's title for Markdown files, else the file name. Undefined unless it is a file.
export async function fileLink(note: vscode.Uri, text: string): Promise<{ href: string; title: string } | undefined> {
  const [file, fragment] = text.trim().split('#');
  const folder = vscode.workspace.getWorkspaceFolder(note);
  let candidates: vscode.Uri[];
  if (/^file:/i.test(file)) {
    candidates = [vscode.Uri.parse(file)];
  } else if (/^[a-z][a-z0-9+.-]+:/i.test(file) || !file) {
    return undefined;
  } else if (path.isAbsolute(file)) {
    candidates = [vscode.Uri.file(file)];
  } else {
    candidates = [vscode.Uri.joinPath(note, '..', file), ...(folder ? [vscode.Uri.joinPath(folder.uri, file)] : [])];
  }
  for (const target of candidates) {
    const stat = await fs.stat(target).then(
      (s) => s,
      () => undefined,
    );
    if (stat?.type === vscode.FileType.File) {
      const relative = path.posix.relative(path.posix.dirname(note.path), target.path);
      return {
        href: encodeURI(relative) + (fragment === undefined ? '' : `#${fragment}`),
        title: isNote(target) ? noteTitle(target) : path.posix.basename(target.path),
      };
    }
  }
  return undefined;
}

// A pasted path in Crepe's link input, made relative to the note; anything else stays as it is.
export async function noteRelativeLink(note: vscode.Uri, text: string): Promise<string> {
  return (await fileLink(note, text))?.href ?? text;
}

// Saves image bytes into the note's assets folder and returns the Markdown-relative path.

export async function saveImage(note: vscode.Uri, name: string, mime: string, data: string): Promise<string> {
  const dir = assetsDir(note);
  await fs.createDirectory(dir);
  // Handwritten drawings keep their double extension so the webview can reopen them for editing.
  const ext = /(\.image)?\.drawing\.svg$/i.exec(name)?.[0].toLowerCase() ?? (path.extname(name).toLowerCase() || MIME_EXTENSIONS[mime] || '.png');
  const fileName = `${Date.now()}${ext}`;
  await fs.writeFile(vscode.Uri.joinPath(dir, fileName), Buffer.from(data, 'base64'));
  return assetsRef(note) + fileName;
}

export async function writeClaudeContext(note: vscode.Uri, text: string): Promise<vscode.Uri> {
  const dir = assetsDir(note);
  await fs.createDirectory(dir);
  const file = vscode.Uri.joinPath(dir, CLAUDE_FILE);
  await fs.writeFile(file, Buffer.from(text));
  return file;
}

// Returns the context lines naming the images asked about; drawings are saved as PNG into the note's
// assets first, other images are named by their path (relative links resolved from the note's folder).
export async function claudeImageLines(note: vscode.Uri, images: { src: string; png?: string }[]): Promise<string[]> {
  if (images.length === 0) {
    return [];
  }
  const dir = assetsDir(note);
  await fs.createDirectory(dir);
  const lines = ['', images.length > 1 ? '## Images in question' : '## Image in question', '', 'Look at it with the Read tool:', ''];
  for (const [i, image] of images.entries()) {
    const linked = `linked in the note as \`${image.src}\``;
    if (image.png) {
      const file = vscode.Uri.joinPath(dir, `.claude-drawing-${i + 1}.png`);
      await fs.writeFile(file, Buffer.from(image.png, 'base64'));
      lines.push(`- \`${vscode.workspace.asRelativePath(file, false)}\` (my handwritten drawing, rendered as PNG; ${linked})`);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(image.src)) {
      lines.push(`- ${image.src}`);
    } else {
      const file = vscode.Uri.joinPath(note, '..', decodeURIComponent(image.src));
      lines.push(`- \`${vscode.workspace.asRelativePath(file, false)}\` (${linked})`);
    }
  }
  return lines;
}

export function proposalsUri(note: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(assetsDir(note), PROPOSALS_FILE);
}

export function suggestionsUri(note: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(assetsDir(note), SUGGESTIONS_FILE);
}

// Collapsed headings: a list for a note, a list per card (keyed by section) for PDF notes.
type Folds = Fold[] | Record<string, Fold[]>;

export async function loadFolds<T extends Folds>(note: vscode.Uri, empty: T): Promise<T> {
  const file = vscode.Uri.joinPath(assetsDir(note), FOLDS_FILE);
  return (await exists(file)) ? JSON.parse(await readText(file)) : empty;
}

// Writes the collapsed headings; with none left the file (and an otherwise empty folder) goes away.
export async function saveFolds(note: vscode.Uri, folds: Folds): Promise<void> {
  const dir = assetsDir(note);
  const file = vscode.Uri.joinPath(dir, FOLDS_FILE);
  if (Object.keys(folds).length > 0) {
    await fs.createDirectory(dir);
    await fs.writeFile(file, Buffer.from(JSON.stringify(folds)));
    return;
  }
  if (await exists(file)) {
    await fs.delete(file);
    if ((await fs.readDirectory(dir)).length === 0) {
      await fs.delete(dir, { recursive: true });
    }
  }
}

// Looks next to the note first; a note copied into another folder only finds its images via search.
async function findAsset(note: vscode.Uri, folder: string, file: string, search: boolean): Promise<vscode.Uri | undefined> {
  const sibling = vscode.Uri.joinPath(note, '..', folder, file);
  if (await exists(sibling)) {
    return sibling;
  }
  if (!search) {
    return undefined;
  }
  // `null` exclude: assets folders are usually hidden via files.exclude.
  const [found] = await vscode.workspace.findFiles(`**/${folder}/${file}`, null, 1);
  return found;
}

// Copies images linked from other notes' assets folders (e.g. after copying a note or pasting an image
// from another note) into this note's own folder and relinks them, so every folder has a single owner.
// `search` also looks for missing images in the whole workspace (too slow to run on every edit).
export async function adoptAssets(note: vscode.Uri, text: string, search = false): Promise<string> {
  const own = noteBase(note);
  let result = text;
  for (const [ref, folder, file] of text.matchAll(ASSET_REF)) {
    const name = decodeURIComponent(folder);
    const target = vscode.Uri.joinPath(assetsDir(note), file);
    if (name === own && (!search || (await exists(target)))) {
      continue;
    }
    const src = await findAsset(note, name + ASSETS_SUFFIX, file, search);
    if (!src) {
      continue;
    }
    await fs.createDirectory(assetsDir(note));
    await fs.copy(src, target, { overwrite: true });
    result = result.replaceAll(ref, assetsRef(note) + file);
  }
  return result;
}

// Moves images that are no longer linked from the note to the trash.
export async function cleanupAssets(document: vscode.TextDocument): Promise<void> {
  const dir = assetsDir(document.uri);
  if (!(await exists(document.uri)) || !(await exists(dir))) {
    return;
  }
  // Unsaved text counts too, so an image pasted right before closing survives until the save lands.
  const text = (await readText(document.uri)) + document.getText();
  for (const [name, type] of await fs.readDirectory(dir)) {
    if (type === vscode.FileType.File && !KEEP_FILES.includes(name) && !CLAUDE_DRAWING.test(name) && !text.includes(name)) {
      await fs.delete(vscode.Uri.joinPath(dir, name), { useTrash: true });
    }
  }
  if ((await fs.readDirectory(dir)).length === 0) {
    await fs.delete(dir, { recursive: true, useTrash: true });
  }
}

// Rewrites the relative links of a note moved from `oldNote` to `newNote` so they point at the same files:
// targets inside the moved item (the note itself or a moved folder) moved along, all others stayed.
// Links into the note's own assets folder are left to the folder's own move.
function relinkMoved(text: string, oldNote: vscode.Uri, newNote: vscode.Uri, oldItem: vscode.Uri, newItem: vscode.Uri): string {
  const oldDir = path.posix.dirname(oldNote.path);
  const newDir = path.posix.dirname(newNote.path);
  const ownAssets = assetsDir(oldNote).path + '/';
  if (oldDir === newDir) {
    return text;
  }
  return text.replace(LINK_REF, (link) => {
    const target = path.posix.join(oldDir, decodeURI(link));
    if (NOT_RELATIVE.test(link) || target.startsWith(ownAssets)) {
      return link;
    }
    const moved = target === oldItem.path || target.startsWith(oldItem.path + '/');
    const newTarget = moved ? newItem.path + target.slice(oldItem.path.length) : target;
    const relative = path.posix.relative(newDir, newTarget);
    return relative === decodeURI(link) ? link : relative.replaceAll(' ', '%20');
  });
}

// Rewrites a note's relative links to a moved file or folder (`oldItem` → `newItem`).
function relinkTarget(text: string, note: vscode.Uri, oldItem: vscode.Uri, newItem: vscode.Uri): string {
  const dir = path.posix.dirname(note.path);
  return text.replace(LINK_REF, (link) => {
    const target = path.posix.join(dir, decodeURI(link));
    if (NOT_RELATIVE.test(link) || (target !== oldItem.path && !target.startsWith(oldItem.path + '/'))) {
      return link;
    }
    return encodeURI(path.posix.relative(dir, newItem.path + target.slice(oldItem.path.length)));
  });
}

// Updates the links of all notes in the workspace (PDF notes included) that point at a moved item;
// notes inside the moved item keep their links (handled by `relinkMoved`).
async function relinkIncoming(oldItem: vscode.Uri, newItem: vscode.Uri): Promise<void> {
  // An explicit exclude replaces files.exclude, which usually hides PDF notes.
  const notes = await vscode.workspace.findFiles('**/*.md', '**/{node_modules,*.assets}/**');
  const name = path.posix.basename(oldItem.path);
  for (const note of notes) {
    if (note.path === newItem.path || note.path.startsWith(newItem.path + '/')) {
      continue;
    }
    const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === note.toString());
    const text = open ? open.getText() : await readText(note);
    if (text.includes(name) || text.includes(encodeURI(name))) {
      await rewriteNote(note, (current) => relinkTarget(current, note, oldItem, newItem));
    }
  }
}

// Fired when files are created, renamed or deleted in VS Code, so open views recheck their links.
export const filesChanged = new vscode.EventEmitter<void>();

// The relative link paths (fragment stripped) among `hrefs` whose files don't exist, seen from `dir`.
export async function missingLinks(dir: vscode.Uri, hrefs: string[]): Promise<string[]> {
  const missing = await Promise.all(hrefs.map(async (href) => !(await exists(vscode.Uri.joinPath(dir, decodeURI(href))))));
  return hrefs.filter((_, i) => missing[i]);
}

async function rewriteNote(note: vscode.Uri, change: (text: string) => Promise<string> | string): Promise<void> {
  const document = await vscode.workspace.openTextDocument(note);
  const text = await change(document.getText());
  if (text === document.getText()) {
    return;
  }
  const edit = new vscode.WorkspaceEdit();
  edit.replace(note, new vscode.Range(0, 0, document.lineCount, 0), text);
  await vscode.workspace.applyEdit(edit);
  await document.save();
}

// Keeps assets folders next to their notes when notes are renamed, moved, copied or deleted in VS Code.
export function registerAssetSync(): vscode.Disposable {
  return vscode.Disposable.from(
    vscode.workspace.onDidRenameFiles(async (e) => {
      for (const { oldUri, newUri } of e.files) {
        await relinkIncoming(oldUri, newUri);
        // The notes and explanations of a PDF follow it; renaming the notes in turn moves their assets folder.
        if (isPdf(oldUri) && isPdf(newUri)) {
          const edit = new vscode.WorkspaceEdit();
          for (const companion of [notesUri, explanationsUri]) {
            if ((await exists(companion(oldUri))) && !(await exists(companion(newUri)))) {
              edit.renameFile(companion(oldUri), companion(newUri));
            }
          }
          await vscode.workspace.applyEdit(edit);
          continue;
        }
        // Notes inside a moved folder keep their links to files outside it.
        if ((await fs.stat(newUri)).type === vscode.FileType.Directory) {
          // An explicit exclude replaces files.exclude, which usually hides PDF notes.
          const notes = await vscode.workspace.findFiles(new vscode.RelativePattern(newUri, '**/*.md'), '**/{node_modules,*.assets}/**');
          for (const note of notes) {
            const old = vscode.Uri.joinPath(oldUri, path.posix.relative(newUri.path, note.path));
            await rewriteNote(note, (text) => relinkMoved(text, old, note, oldUri, newUri));
          }
          continue;
        }
        if (!isNote(oldUri) || !isNote(newUri)) {
          continue;
        }
        const oldDir = assetsDir(oldUri);
        const newDir = assetsDir(newUri);
        const moveAssets = (await exists(oldDir)) && !(await exists(newDir));
        if (moveAssets) {
          await fs.rename(oldDir, newDir);
        }
        const oldRef = new RegExp(`(?<=[("'<])${escapeRegExp(assetsRef(oldUri))}`, 'g');
        await rewriteNote(newUri, (text) => {
          const relinked = relinkMoved(text, oldUri, newUri, oldUri, newUri);
          return moveAssets ? relinked.replace(oldRef, assetsRef(newUri)) : relinked;
        });
      }
      filesChanged.fire();
    }),
    vscode.workspace.onDidCreateFiles(async (e) => {
      filesChanged.fire();
      for (const uri of e.files.filter(isNote)) {
        await rewriteNote(uri, (text) => adoptAssets(uri, text, true));
      }
    }),
    vscode.workspace.onDidDeleteFiles(async (e) => {
      filesChanged.fire();
      // A deleted PDF takes its notes file (and thus its assets folder) and explanations along.
      const companions = e.files.filter(isPdf).flatMap((pdf) => [notesUri(pdf), explanationsUri(pdf)]);
      const notes = await Promise.all(companions.map(async (uri) => ((await exists(uri)) ? [uri] : [])));
      for (const uri of notes.flat()) {
        await fs.delete(uri, { useTrash: true });
      }
      for (const uri of [...e.files.filter(isNote), ...notes.flat()]) {
        if (await exists(assetsDir(uri))) {
          await fs.delete(assetsDir(uri), { recursive: true, useTrash: true });
        }
      }
    }),
  );
}
