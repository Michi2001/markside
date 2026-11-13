import type { Drawing, DrawingFile } from './drawing';

// Connection to the extension shared by all webviews (Markdown note, PDF annotations).

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void };

const vscode = acquireVsCodeApi();

export const host = {
  // Folder of the note as a webview URI; relative image paths are resolved against it.
  baseUri: '',
  // Workspace folder as a webview URI (empty outside one); link tooltips show paths from there.
  workspaceUri: '',
  // Setting mdLive.drawingDevice: draw in this webview ('mac') or on the drawing page served by the
  // extension, opened on the iPad ('ipad', 'ipadUsb') or in a browser window on the Mac ('sidecar').
  drawingDevice: 'mac',
  // VS Code's "Go Back"/"Go Forward" key bindings (search: back to where it started).
  navigationKeys: { back: [] as string[], forward: [] as string[] },
  // PDF view: the font size 'auto' stands for (undefined until the PDF is loaded).
  autoFontSize: undefined as (() => number | undefined) | undefined,
};

// Font size of the note or PDF; 'auto' (PDFs only) follows `host.autoFontSize`.
let fontSize: number | 'auto' = 16;

let counter = 0;
const pendingUploads = new Map<number, (path: string) => void>();
const pendingDrawings = new Map<number, (path: string | null) => void>();
const pendingClipboard = new Map<number, (text: string) => void>();
const pendingLinks = new Map<number, (links: (FileLink | null)[]) => void>();
const pendingChecks = new Map<number, (missing: string[]) => void>();
const fileListeners = new Set<() => void>();

export interface FileLink {
  href: string;
  title: string;
}

export function post(msg: unknown): void {
  vscode.postMessage(msg);
}

export function resolveUrl(url: string): string {
  if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) {
    return url;
  }
  return new URL(url, host.baseUri).toString();
}

function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(',')[1]);
    reader.readAsDataURL(file);
  });
}

// Saves a file into the note's assets folder and resolves with its relative path.
export function saveFile(file: DrawingFile): Promise<string> {
  const id = ++counter;
  vscode.postMessage({ type: 'saveImage', id, ...file });
  return new Promise<string>((resolve) => pendingUploads.set(id, resolve));
}

export async function uploadImage(file: File): Promise<string> {
  return saveFile({ name: file.name, mime: file.type, data: await fileToBase64(file) });
}

// The extension sends the drawing to the drawing page (iPad or browser window) and saves the result.
// `src` (the edited image, none for a new drawing) lets the extension place a late result itself.
export function drawRemotely(drawing: Drawing, src?: string): Promise<string | null> {
  const id = ++counter;
  vscode.postMessage({ type: 'drawRemote', id, drawing, src: src ?? null });
  return new Promise((resolve) => pendingDrawings.set(id, resolve));
}

// The clipboard's plain text, read by the extension (webviews can't read the clipboard on demand).
// With `link`, a path into the workspace comes back relative to the note.
export function readClipboard(link = false): Promise<string> {
  const id = ++counter;
  vscode.postMessage({ type: 'readClipboard', id, link });
  return new Promise((resolve) => pendingClipboard.set(id, resolve));
}

// Pasted or dropped paths (workspace-relative, absolute, file URIs) as links relative to the note;
// null for what isn't a file.
export function resolveLinks(paths: string[]): Promise<(FileLink | null)[]> {
  const id = ++counter;
  vscode.postMessage({ type: 'resolveLinks', id, paths });
  return new Promise((resolve) => pendingLinks.set(id, resolve));
}

// The relative link paths among `hrefs` (no fragment) whose files don't exist.
export function checkLinks(hrefs: string[]): Promise<string[]> {
  const id = ++counter;
  vscode.postMessage({ type: 'checkLinks', id, hrefs });
  return new Promise((resolve) => pendingChecks.set(id, resolve));
}

// Calls `listener` whenever files were created, renamed or deleted in VS Code; returns the unsubscribe.
export function onFilesChanged(listener: () => void): () => void {
  fileListeners.add(listener);
  return () => fileListeners.delete(listener);
}

function setFontSize(value: number | 'auto'): void {
  fontSize = value;
  applyFontSize();
}

// Font size of the notes in px (CSS px of the notes column in the PDF view).
export function noteFontSize(): number {
  return fontSize === 'auto' ? (host.autoFontSize?.() ?? 16) : fontSize;
}

export function applyFontSize(): void {
  const size = noteFontSize();
  document.body.style.setProperty('--mdlive-font-size', `${size}px`);
  // The PDF view tells the extension what 'auto' resolved to (shown in the font size quick pick).
  const auto = host.autoFontSize?.();
  if (auto !== undefined) {
    post({ type: 'autoFontSize', size: auto });
  }
  // Unitless, for sizes calc() can't derive from a length (Crepe's toolbar).
  document.body.style.setProperty('--mdlive-font-scale', `${size / 16}`);
}

export function applyInit(msg: {
  baseUri: string;
  workspaceUri: string;
  theme: string;
  fontSize: number | 'auto';
  drawingDevice: string;
  navigationKeys: { back: string[]; forward: string[] };
}): void {
  host.baseUri = msg.baseUri;
  host.workspaceUri = msg.workspaceUri;
  host.navigationKeys = msg.navigationKeys;
  host.drawingDevice = msg.drawingDevice;
  document.body.dataset.theme = msg.theme;
  setFontSize(msg.fontSize);
}

// Handles the messages every webview understands; returns false for the others.
export function handleHostMessage(msg: any): boolean {
  switch (msg.type) {
    case 'theme':
      document.body.dataset.theme = msg.theme;
      return true;
    case 'fontSize':
      setFontSize(msg.fontSize);
      return true;
    case 'drawingDevice':
      host.drawingDevice = msg.device;
      return true;
    case 'drawingSaved':
      pendingDrawings.get(msg.id)?.(msg.path);
      pendingDrawings.delete(msg.id);
      return true;
    case 'clipboardText':
      pendingClipboard.get(msg.id)?.(msg.text);
      pendingClipboard.delete(msg.id);
      return true;
    case 'linksResolved':
      pendingLinks.get(msg.id)?.(msg.links);
      pendingLinks.delete(msg.id);
      return true;
    case 'missingLinks':
      pendingChecks.get(msg.id)?.(msg.missing);
      pendingChecks.delete(msg.id);
      return true;
    case 'filesChanged':
      fileListeners.forEach((listener) => listener());
      return true;
    case 'imageSaved':
      pendingUploads.get(msg.id)?.(msg.path);
      pendingUploads.delete(msg.id);
      return true;
  }
  return false;
}
