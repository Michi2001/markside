import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { registerAssetSync } from './assets';
import { DrawingServer, getDrawingDevice, usbAddresses } from './drawingServer';
import { type FontSize, FontSizes, isPdf } from './fontSizes';
import { setKeybindingsFile } from './keybindings';
import { LiveEditorProvider, saveToNote } from './liveEditor';
import { PdfEditorProvider } from './pdfEditor';
import { registerWaiting } from './waiting';

export function activate(context: vscode.ExtensionContext): void {
  setKeybindingsFile(context.globalStorageUri.fsPath);
  // Persisted so the URL bookmarked on the iPad stays valid.
  let token = context.globalState.get<string>('ipadToken');
  if (!token) {
    token = crypto.randomBytes(16).toString('hex');
    context.globalState.update('ipadToken', token);
  }
  // Started on demand (drawing request, showing the address) and stopped again when idle.
  const drawingServer = new DrawingServer(
    vscode.Uri.joinPath(context.extensionUri, 'dist'),
    token,
    vscode.Uri.joinPath(context.globalStorageUri, 'sidecar-browser').fsPath,
    saveToNote,
  );
  const fontSizes = new FontSizes(context.globalState);
  const provider = new LiveEditorProvider(context.extensionUri, drawingServer, fontSizes);
  const pdfProvider = new PdfEditorProvider(context.extensionUri, drawingServer, fontSizes);
  const toggleExplanations = () => {
    const config = vscode.workspace.getConfiguration('mdLive');
    return config.update('pdfExplanationsExpanded', !config.get<boolean>('pdfExplanationsExpanded', false), vscode.ConfigurationTarget.Global);
  };

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(LiveEditorProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerCustomEditorProvider(PdfEditorProvider.viewType, pdfProvider, {
      webviewOptions: { retainContextWhenHidden: true },
      // Split view on the same PDF; every panel syncs through the shared notes TextDocument.
      supportsMultipleEditorsPerDocument: true,
    }),
    vscode.commands.registerCommand('mdLive.open', (uri?: vscode.Uri) =>
      switchEditor(uri, LiveEditorProvider.viewType),
    ),
    vscode.commands.registerCommand('mdLive.openAsText', (uri?: vscode.Uri) =>
      switchEditor(uri, 'default'),
    ),
    vscode.commands.registerCommand('mdLive.nextEditorInGroup', () => switchTab(1, 'workbench.action.nextEditorInGroup')),
    vscode.commands.registerCommand('mdLive.previousEditorInGroup', () => switchTab(-1, 'workbench.action.previousEditorInGroup')),
    vscode.commands.registerCommand('mdLive.sendSelectionToClaude', () =>
      provider.postToActivePanel('requestSelection'),
    ),
    vscode.commands.registerCommand('mdLive.reviewNote', () => provider.postToActivePanel('requestReview')),
    vscode.commands.registerCommand('mdLive.insertDrawing', () => provider.postToActivePanel('insertDrawing')),
    vscode.commands.registerCommand('mdLive.chooseTheme', chooseTheme),
    // Two variants each, so the editor title shows the state (shown/hidden, running).
    vscode.commands.registerCommand('mdLive.toggleExplanations', toggleExplanations),
    vscode.commands.registerCommand('mdLive.toggleExplanations.off', toggleExplanations),
    vscode.commands.registerCommand('mdLive.dividers', () => pdfProvider.dividers()),
    vscode.commands.registerCommand('mdLive.fitPdfWidth', () => pdfProvider.fitWidth()),
    vscode.commands.registerCommand('mdLive.explainSlides', () => pdfProvider.explainSlides()),
    vscode.commands.registerCommand('mdLive.explainSlides.running', () => pdfProvider.explainSlides()),
    vscode.commands.registerCommand('mdLive.chooseFontSize', () => chooseFontSize(fontSizes, pdfProvider)),
    // Before the rename, so the reopened editor already finds the note's size.
    vscode.workspace.onWillRenameFiles((e) => e.waitUntil(Promise.all(e.files.map((f) => fontSizes.rename(f.oldUri, f.newUri))))),
    vscode.commands.registerCommand('mdLive.chooseDrawingDevice', chooseDrawingDevice),
    // One variant per device, so the editor title shows the current device's icon.
    ...DEVICES.map((d) => vscode.commands.registerCommand(`mdLive.chooseDrawingDevice.${d.value}`, chooseDrawingDevice)),
    ...registerDeviceStatus(),
    registerWaiting(),
    vscode.commands.registerCommand('mdLive.showIpadUrl', () => showIpadUrl(drawingServer)),
    vscode.commands.registerCommand('mdLive.renewIpadUrl', async () => {
      const token = crypto.randomBytes(16).toString('hex');
      await context.globalState.update('ipadToken', token);
      drawingServer.setToken(token);
      await showIpadUrl(drawingServer);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      // Restarted on the next request (sidecar listens on another interface).
      if (e.affectsConfiguration('mdLive.drawingDevice') || e.affectsConfiguration('mdLive.ipadPort')) {
        drawingServer.stop();
      }
    }),
    drawingServer,
    registerAssetSync(),
  );
}

async function showIpadUrl(server: DrawingServer): Promise<void> {
  if (!['ipad', 'ipadUsb'].includes(getDrawingDevice())) {
    await vscode.workspace.getConfiguration('mdLive').update('drawingDevice', 'ipad', vscode.ConfigurationTarget.Global);
  }
  // Runs for a while, so the page can be opened and bookmarked on the iPad.
  server.start();
  if (getDrawingDevice() === 'ipadUsb' && usbAddresses().length === 0) {
    vscode.window.showWarningMessage('No USB connection to the iPad found – connect it with a cable (the server follows once it is there).');
  }
  const url = await vscode.window.showQuickPick(server.urls(), {
    placeHolder: 'Copy the address for the iPad (the .local name keeps working when the IP changes)',
  });
  if (url) {
    await vscode.env.clipboard.writeText(url);
    vscode.window.showInformationMessage(`Copied ${url} – open it in Safari on the iPad (Universal Clipboard: just paste there).`);
  }
}

export function deactivate(): void {}

const DEVICES = [
  { label: '$(device-desktop) Mac', description: 'Draw in the editor window', value: 'mac' },
  { label: '$(device-mobile) iPad', description: 'Safari on the iPad (same network)', value: 'ipad' },
  { label: '$(plug) iPad (USB)', description: 'Safari on the iPad, only via USB cable (public networks)', value: 'ipadUsb' },
  { label: '$(screen-full) Sidecar', description: 'Full screen window on the Sidecar display', value: 'sidecar' },
];

async function chooseDrawingDevice(): Promise<void> {
  const current = getDrawingDevice();
  const items = DEVICES.map((d) => ({ ...d, picked: d.value === current }));
  const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Where handwriting (Alt+D) opens' });
  if (picked) {
    await vscode.workspace.getConfiguration('mdLive').update('drawingDevice', picked.value, vscode.ConfigurationTarget.Global);
  }
}

// Status bar entry showing the drawing device while a live editor is active; click to switch.
function registerDeviceStatus(): vscode.Disposable[] {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  item.command = 'mdLive.chooseDrawingDevice';
  item.tooltip = 'Drawing device for handwriting (click to switch)';
  const update = (): void => {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (!(input instanceof vscode.TabInputCustom && [LiveEditorProvider.viewType, PdfEditorProvider.viewType].includes(input.viewType))) {
      item.hide();
      return;
    }
    const device = DEVICES.find((d) => d.value === getDrawingDevice()) ?? DEVICES[0];
    item.text = device.label;
    item.show();
  };
  update();
  return [
    item,
    vscode.window.tabGroups.onDidChangeTabs(update),
    vscode.window.tabGroups.onDidChangeTabGroups(update),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('mdLive.drawingDevice') && update()),
  ];
}

async function chooseTheme(): Promise<void> {
  const items = [
    { label: 'Auto', description: 'Follow VS Code theme', value: 'auto' },
    { label: 'Light', description: 'Always light', value: 'light' },
    { label: 'Dark', description: 'Always dark', value: 'dark' },
  ];
  const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Color mode of Markside' });
  if (picked) {
    await vscode.workspace.getConfiguration('mdLive').update('theme', picked.value, vscode.ConfigurationTarget.Global);
  }
}

// Sets the font size of the active note or PDF only; "Default" makes it follow mdLive.fontSize again.
async function chooseFontSize(fontSizes: FontSizes, pdfProvider: PdfEditorProvider): Promise<void> {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (!(input instanceof vscode.TabInputCustom && [LiveEditorProvider.viewType, PdfEditorProvider.viewType].includes(input.viewType))) {
    vscode.window.showWarningMessage('No Markside note or PDF is active.');
    return;
  }
  const own = fontSizes.own(input.uri);
  const fallback = vscode.workspace.getConfiguration('mdLive').get<number>('fontSize', 16);
  const auto = pdfProvider.autoFontSize(input.uri);
  const autoLabel = auto === undefined ? 'Auto' : `Auto, ${auto} px`;
  // PDFs default to 'auto' (like the PDF's body text), notes to the setting.
  const items = [
    isPdf(input.uri)
      ? { label: auto === undefined ? 'Auto (default)' : `Auto (default): ${auto} px`, description: own === undefined || own === 'auto' ? 'current' : "like the PDF's body text", value: undefined as FontSize | undefined }
      : { label: `Default (${fallback} px)`, description: own === undefined ? 'current' : 'setting mdLive.fontSize', value: undefined as FontSize | undefined },
    ...[8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24].map((size) => ({
      label: `${size} px`,
      description: size === own ? 'current' : '',
      value: size as FontSize | undefined,
    })),
  ];
  const name = decodeURIComponent(input.uri.path.split('/').pop()!);
  const current = fontSizes.get(input.uri);
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: `Font size of ${name} (current: ${current === 'auto' ? autoLabel : `${current} px`})`,
  });
  if (picked) {
    await fontSizes.set(input.uri, picked.value);
  }
}

function tabUri(tab: vscode.Tab | undefined): vscode.Uri | undefined {
  const input = tab?.input;
  if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom) {
    return input.uri;
  }
  return undefined;
}

// VS Code's next/previous editor commands open the tab without options, and a custom editor then
// fails with "could not be opened" (CustomEditorInput.applyOptions reads `options.selection`).
// Custom editor tabs are opened with options instead; everything else goes to the built-in command.
async function switchTab(offset: number, builtIn: string): Promise<void> {
  const group = vscode.window.tabGroups.activeTabGroup;
  // Wraps around like the built-in commands: at the first/last tab the target is the other end, which
  // must not go to the built-in command either if it is a custom editor.
  const count = group.tabs.length;
  const tab = group.tabs[(group.tabs.findIndex((t) => t.isActive) + offset + count) % count];
  if (!(tab?.input instanceof vscode.TabInputCustom)) {
    await vscode.commands.executeCommand(builtIn);
    return;
  }
  await vscode.commands.executeCommand('vscode.openWith', tab.input.uri, tab.input.viewType, {
    viewColumn: group.viewColumn,
    preview: tab.isPreview,
  });
}

// Replaces the active tab with the same file opened in another editor type.
async function switchEditor(uri: vscode.Uri | undefined, viewType: string): Promise<void> {
  const oldTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const target = uri ?? tabUri(oldTab);
  if (!target) {
    vscode.window.showWarningMessage('No Markdown file is active.');
    return;
  }
  await vscode.commands.executeCommand('vscode.openWith', target, viewType);
  if (oldTab && tabUri(oldTab)?.toString() === target.toString()) {
    await vscode.window.tabGroups.close(oldTab);
  }
}
