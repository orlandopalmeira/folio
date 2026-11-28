import * as vscode from "vscode";
import { FolioViewProvider } from "./FolioViewProvider.js";

export function activate(context: vscode.ExtensionContext): void {
  const provider = new FolioViewProvider(context.extensionUri);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(FolioViewProvider.viewId, provider),
    vscode.commands.registerCommand("folio.refresh", () => provider.refresh()),
    // Keep the panel in sync with what the user does in the editor.
    vscode.workspace.onDidSaveTextDocument(() => provider.refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => provider.refresh()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("folio")) provider.refresh();
    }),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) provider.refresh();
    }),
  );
}

export function deactivate(): void {}
