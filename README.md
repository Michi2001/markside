# Markside

**Markside turns VS Code into a note-taking app for studying.**

Live Markdown editing and PDF margin notes, with handwriting and Claude Code integration. Markdown notes are edited in their rendered form (like Obsidian or Typora), and lecture slides open as PDFs with always-visible notes next to every page. Everything is stored as plain Markdown next to your files, so notes stay readable on GitHub, in Obsidian or in any text editor.

https://github.com/user-attachments/assets/1b1b6b3e-4b06-4faf-919f-758eef49fd7b

> **Status:** personal project, work in progress. Developed and tested on macOS only; the iPad/Sidecar features require a Mac. File formats may still change.

## Features

### Live Markdown editor
- Edit `.md` files in their rendered form, in a single tab (built on [Milkdown Crepe](https://milkdown.dev)): headings, lists, tables, code blocks, math (KaTeX), task lists, [Mermaid](https://mermaid.js.org) diagrams.
- **Raw Markdown stays untouched:** only the blocks you actually change are reformatted; everything else keeps its original source, so diffs stay small.
- Inline title like Obsidian: editing it renames the file.
- Paste or drop images; they are saved in a per-note folder `note.assets/` and moved, copied and cleaned up together with the note.
- Resize images by dragging their corners; images can also sit inside list items.
- **Function plots with sliders** (like Desmos): a ```` ```plot ```` block draws functions written in LaTeX or plain math (`f(x) = a \sin(b x)`, `y = x^2/4`); every parameter gets a slider (`a = 1.5 [0, 5]`), its value is saved in the block when released. An expression list like Desmos (left of the graph when the note is wide enough, else below it): click a row to edit it, the empty last row adds one, drag a row's left edge (or `Alt+↑/↓`) to reorder, click a curve's color dot to hide or show it. Multi-letter names work once defined (`SigMult(x) = …`, `rate = 2 [0, 5]`). Resize it by dragging its corners like an image (the list moves beside the graph once it is wide enough; double-click a corner for the automatic width). Drag to pan, scroll or pinch to zoom; formulas get auto-closed brackets and syntax colors like inline math. `Alt+F` plots the formula at the cursor with a slider for each parameter. Plots and tables also work inside bullet lists (slash menu, `Alt+F` / `Alt+T`).
- Block-level HTML is rendered (sanitized; double-click edits the source), `<details>` sections collapse.
- Relative links to other files open in the neighboring editor group, `#L12-L20` selects those lines.
- Link a file by pasting its path ("Copy Relative Path") or by dragging it from the Explorer with `Shift`: the link is stored relative to the note and titled after the file; hovering shows its path in the workspace. Moving or renaming a linked file in VS Code updates the links to it; links to files that no longer exist are struck through.
- Colored highlights (`==text==`, compatible with Obsidian Highlightr), collapsible sections, moving list items with `Alt+↑/↓`, keyboard shortcuts for all formatting.

### PDF margin notes
- PDFs open with a notes column next to every page. Each page has its own note, and text or areas you highlight get their own notes.
- Notes are full Markdown editors (images, math, lists, handwriting) and are placed **directly on the slide** when there is free space next to the highlight, otherwise in the margin, connected by a line.
- Highlights in four colors or random custom colors; area snapshots; undo/redo; lecture-end markers between pages.
- The PDF's own links work (citations, sections, URLs); VS Code's Go Back key returns to where you clicked.
- Stored in `paper.pdf.md` next to the PDF; the PDF itself is never modified.

### Handwriting
- An infinite, OneNote-like canvas for handwritten notes and sketches (pen, highlighter, eraser, lasso, shapes, insert space), saved as SVG with the stroke data embedded, so drawings stay editable.
- Draw on top of images in a note.
- **Draw on an iPad with Apple Pencil:** either in Safari on the iPad (local server, Wi-Fi or USB) or full screen on a Sidecar display.

### Claude Code integration (optional)
- `Alt+K` sends the selected passage, highlight or page, together with your notes on it, to [Claude Code](https://claude.com/claude-code) as context for a question.
- Claude can explain slides in advance: every slide gets its key message and a short explanation, shown in the page's note card. Your own additions are kept apart (italics).
- With `Alt+Shift+K`, Claude may also change things: in a PDF it proposes a short annotation, in a note it suggests corrections (wrong or imprecise statements, typos, a central point missing entirely; no extra examples or details) shown right in the text (struck-through and inserted words) that you apply or dismiss with one click. Without a selection it reviews the whole note, against the PDF next to it if there is one. All of this runs in your Claude Code chat, so follow-up questions keep the context; `Alt+K` on a suggestion asks about it.

## Installation

Markside is not on the VS Code Marketplace yet. Install it from a release:

1. Download `markside-<version>.vsix` from the [Releases](../../releases) page.
2. Run `code --install-extension markside-<version>.vsix` (or in VS Code: *Extensions* → `…` → *Install from VSIX…*).

Or build it yourself:

```bash
npm install
npm run package
code --install-extension markside-0.2.0.vsix
```

### Requirements
- VS Code 1.95 or newer.
- Optional, for the Claude features: the [Claude Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) extension and the `claude` CLI. To let Claude explain slides, copy [`skills/explain-slides`](skills/explain-slides/SKILL.md) to `~/.claude/skills/`. Claude writes explanations and annotations in English; set `mdLive.claudeLanguage` (e.g. `German`) for another language.
- Optional, for drawing on the Sidecar display: Google Chrome.

### Helper files

Markside hides the helper files it creates next to your notes and PDFs in the Explorer (default rules for `files.exclude`, merged with your own): a note's `note.assets/` folder while `note.md` exists, a PDF's notes `paper.pdf.md` while `paper.pdf` exists, and Claude's explanations `*.pdf.claude.md`. To show them again, set the pattern to `false` in your settings, e.g. `"files.exclude": { "**/*.assets": false }`.

## Usage

- Open a `.md` file and click the pencil icon in the editor title (or *Markside: Open in Live Editor*). The `</>` icon switches back to the raw Markdown.
- PDFs open in Markside by default. Select text and press `Alt+W` to highlight it, `Alt+Shift+W` to highlight it and write a note.
- `Alt+D` opens the handwriting canvas.

The full manual with all features and settings is in [docs/usage.md](docs/usage.md).

### Keyboard shortcuts

`Alt` is the `Option` key on a Mac. Formatting shortcuts toggle and apply to the selection; with only a cursor they switch the format on or off for the text typed next. With `Shift` added (`Alt+Shift+B`, …) they apply to the whole list item under the cursor.

| Shortcut | Action |
|---|---|
| `Alt+B` / `Alt+I` / `Alt+S` | Bold / italic / strikethrough |
| `Alt+W` (or `Alt+H`) | Yellow highlight |
| `Alt+Q` / `Alt+E` / `Alt+R` | Red / green / blue highlight |
| `Alt+X` | Remove highlights |
| `Alt+C` / `Alt+M` | Inline code / inline math |
| `Alt+G` | Gray out less important text (`<span style="color: gray;">`) |
| `Alt+1` … `Alt+4` | Heading level 1–4 (same level again: back to paragraph) |
| `Alt+^` | Clear formatting: bold, italic, code, highlights etc. (links stay), headings back to paragraph |
| `Alt+Y` | Collapse/expand the section or list item at the cursor, or the list below a paragraph |
| `Alt+↑` / `Alt+↓` | Move list item or block up/down |
| `Tab` / `Shift+Tab` | Indent/outdent list item; in a heading, change its level |
| `Alt+D` | Insert handwriting |
| `Alt+F` | Plot the formula at the cursor (with sliders for its parameters), else insert an empty plot |
| `Alt+T` | Insert a table below the current line (inside a list item too) |
| `Cmd+Shift+V` | Paste as plain text |
| `Alt+K` | Ask Claude Code about the selection |
| `Alt+Shift+K` | Ask and let Claude suggest changes; without a selection: review the whole note |

Search (notes and PDF text):

| Shortcut | Action |
|---|---|
| `Cmd+F` | Search (prefilled with the selection) |
| `Enter` / `Shift+Enter` | Next / previous match |
| `Esc` | Close and jump back to where the search started |
| `Cmd+Enter` | Close and stay at the match (selected); a click into the document also stays |
| VS Code's Go Back / Go Forward (`Ctrl+-` / `Ctrl+Shift+-`, or your own bindings) | After the search: jump back to where it started / forward to the match |

In the PDF view (text selected in the PDF):

| Shortcut | Action |
|---|---|
| `Alt+Q` / `W` / `E` / `R` | Highlight red / yellow / green / blue |
| `Alt+Shift+Q` / `W` / `E` / `R`, `Alt+A` | Highlight and open a note (`Alt+A`: random color) |
| `Alt` + drag | Note on an area of the page (with snapshot) |
| `Alt+K` | Ask Claude about the selection, the highlight under the pointer or the page |
| `Alt+Shift+K` | The same, and Claude proposes an annotation |
| `Delete` (pointer over a highlight), `Shift+Delete` (in a note) | Delete highlight and note |
| `Cmd+Z` / `Cmd+Shift+Z` (outside notes) | Undo/redo creating and deleting notes |
| `Ctrl`+wheel / pinch | Zoom pages and notes together |
| `Alt+1` (outside notes) | Fit the pages to the window's width (again: back) |
| VS Code's Go Back / Go Forward (`Ctrl+-` / `Ctrl+Shift+-`, or your own bindings) | After following a link: back to where you clicked / forward to the target |

## Files on disk

| File | Content |
|---|---|
| `note.md` | The note itself (standard Markdown; resized images as `<img width>`, colored highlights as `<mark>`) |
| `note.assets/` | Images and drawings of the note (`*.drawing.svg`, strokes embedded in `<metadata>`), collapsed sections (`.folds.json`) |
| `paper.pdf.md` | Notes of a PDF: `## Page N` = page note, `### [quote](#p3=x,y,w,h)` = note on a highlight |
| `paper.pdf.assets/` | Images and area snapshots of the PDF notes, context files for Claude |
| `paper.pdf.claude.md` | Claude's explanations of the slides |

## How it works

Markside consists of two custom editors (Markdown and PDF) whose webviews talk to the extension host over `postMessage`, plus a separate drawing page for the iPad. A few parts that were more interesting to build:

- **The `TextDocument` is the single source of truth.** The webview is only a view; every change is sent as full Markdown and applied as a minimal edit (only the changed middle part), so VS Code's undo, dirty state and Git diffs behave like in a normal text editor. Echo prevention on both sides keeps changes from bouncing back.
- **Source preservation** ([`preserve.ts`](src/preserve.ts)): the Markdown serializer normalizes the whole document on every keystroke. To avoid that, the extension splits old and new text into top-level blocks with remark, matches them by their normalized form (LCS), and keeps the original source of every unchanged block.
- **Placing notes on the slide** ([`pdf/main.ts`](src/webview/pdf/main.ts)): free space on a rendered page is detected from the canvas pixels, and a summed-area table over a grid finds the closest free spot for each note whose connector line crosses no content and no other note.
- **Drawings as editable SVGs** ([`drawing.ts`](src/webview/drawing.ts)): strokes are stored as pressure-dependent polylines inside the SVG's metadata, so a drawing displays everywhere as a normal image and reopens with all strokes.
- **iPad drawing** ([`drawingServer.ts`](src/drawingServer.ts)): an on-demand local HTTP server with a secret token pushes drawing requests to the iPad via server-sent events. Drafts and finished drawings are kept in the iPad's local storage and resent until the Mac confirms them, so nothing gets lost when VS Code reloads or the connection drops.

[CLAUDE.md](CLAUDE.md) describes the architecture and message protocol in full detail.

## Security notes

- **iPad drawing server: recommended for private, trusted networks only.** The connection is plain HTTP, protected only by a secret token in the URL. The server only runs when the drawing device is set to `ipad`, `ipadUsb` or `sidecar`, and stops two minutes after the last drawing. In public networks, use `ipadUsb` (USB cable only) or `sidecar` (localhost only).
- Explaining slides runs `claude -p` in the PDF's folder with read access and write access to the explanations file only.

## Known limitations

- Developed on macOS only; Windows and Linux are untested.
- `Alt` shortcuts block some characters typed with `Option` on a Mac (e.g. `[`, `]` and `€` on German keyboards, accent dead keys on US keyboards).
- File operations outside VS Code (Finder, terminal, Git) are not tracked: move or copy a note together with its `.assets` folder.
- When a note is copied from another workspace, its images are not found and the links in the copy break.
- Sidecar auto-connect uses a private macOS framework and may break with macOS updates.

## Development

```bash
npm install
npm run build        # or: npm run watch
npx tsc --noEmit     # typecheck
npm run package      # build the .vsix
```

To debug, add a launch configuration of type `extensionHost` (`.vscode/` is not part of the repo).

## License

[MIT](LICENSE)
