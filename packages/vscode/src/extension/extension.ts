import * as vscode from "vscode";
import { FolioViewProvider } from "./FolioViewProvider.js";

/** How often Folio checks GitHub for newly published versions. */
const FETCH_INTERVAL = 5 * 60 * 1000;

export function activate(context: vscode.ExtensionContext): void {
  const provider = new FolioViewProvider(context.extensionUri);
  const timer = setInterval(() => void provider.fetch(FETCH_INTERVAL - 1000), FETCH_INTERVAL);

  // Files deleted, renamed or changed outside the editor (Explorer, Excel,
  // another tool), or a branch switched from a terminal: refresh soon after.
  let pending: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => void provider.refresh(), 400);
  };
  const watcher = vscode.workspace.createFileSystemWatcher("**/*");

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(FolioViewProvider.viewId, provider, {
      // Keep typed text and chosen answers when the user opens another view.
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("folio.refresh", () =>
      provider.refresh().then(() => provider.fetch()),
    ),
    // Keep the panel in sync with what the user does in the editor.
    vscode.workspace.onDidSaveTextDocument(() => provider.refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => provider.refresh()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("folio")) provider.refresh();
    }),
    vscode.window.onDidChangeWindowState((state) => {
      // Coming back to VS Code: refresh now, and check GitHub if it's been a while.
      if (state.focused) void provider.refresh().then(() => provider.fetch(60_000));
    }),
    watcher,
    watcher.onDidCreate(soon),
    watcher.onDidChange(soon),
    watcher.onDidDelete(soon),
    { dispose: () => clearInterval(timer) },
    { dispose: () => pending && clearTimeout(pending) },
  );
}

export function deactivate(): void {}
