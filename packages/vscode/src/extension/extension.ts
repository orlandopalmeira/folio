import * as vscode from "vscode";
import { FolioViewProvider } from "./FolioViewProvider.js";

/** How often Folio checks GitHub for newly published versions. */
const FETCH_INTERVAL = 5 * 60 * 1000;

export function activate(context: vscode.ExtensionContext): void {
  const provider = new FolioViewProvider(context.extensionUri);
  const timer = setInterval(() => void provider.fetch(FETCH_INTERVAL - 1000), FETCH_INTERVAL);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(FolioViewProvider.viewId, provider),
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
    { dispose: () => clearInterval(timer) },
  );
}

export function deactivate(): void {}
