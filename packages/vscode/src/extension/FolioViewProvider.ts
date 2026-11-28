import { basename } from "node:path";
import * as vscode from "vscode";
import { Repository } from "@folio/core";
import { NodeGitRunner } from "@folio/core/node";
import type { FolioState, HostToWebview, WebviewToHost } from "../shared/messages.js";

export class FolioViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "folio.home";

  private view: vscode.WebviewView | undefined;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");

    view.webview.options = { enableScripts: true, localResourceRoots: [webviewRoot] };
    view.webview.html = renderHtml(view.webview, webviewRoot);

    view.webview.onDidReceiveMessage((message: WebviewToHost) => {
      if (message.type === "ready" || message.type === "refresh") void this.refresh();
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) void this.refresh();
    });
  }

  async refresh(): Promise<void> {
    if (!this.view?.visible) return;
    this.post({ type: "state", state: await readState() });
  }

  private post(message: HostToWebview): void {
    void this.view?.webview.postMessage(message);
  }
}

async function readState(): Promise<FolioState> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return { kind: "no-folder" };

  const git = new NodeGitRunner(folder.uri.fsPath);
  const inside = await git.run(["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
  if (inside.exitCode !== 0) return { kind: "not-a-repository" };

  try {
    const repo = new Repository(git);
    const [status, defaultBranch] = await Promise.all([repo.status(), repo.defaultBranch()]);
    return {
      kind: "ready",
      repositoryName: basename(folder.uri.fsPath),
      defaultBranch,
      ...status,
    };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

function renderHtml(webview: vscode.Webview, root: vscode.Uri): string {
  const nonce = createNonce();
  const script = webview.asWebviewUri(vscode.Uri.joinPath(root, "index.js"));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(root, "index.css"));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
    `script-src 'nonce-${nonce}'`,
  ].join("; ");

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="stylesheet" href="${style}" />
    <title>Folio</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" nonce="${nonce}" src="${script}"></script>
  </body>
</html>`;
}

function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
