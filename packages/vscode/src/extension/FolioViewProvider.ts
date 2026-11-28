import { basename } from "node:path";
import * as vscode from "vscode";
import { DraftError, Drafts, GitCommandError, Repository } from "@folio/core";
import { NodeGitRunner } from "@folio/core/node";
import type { FolioState, HostToWebview, Operation, WebviewToHost } from "../shared/messages.js";

export class FolioViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "folio.home";

  private view: vscode.WebviewView | undefined;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");

    view.webview.options = { enableScripts: true, localResourceRoots: [webviewRoot] };
    view.webview.html = renderHtml(view.webview, webviewRoot);

    view.webview.onDidReceiveMessage((message: WebviewToHost) => void this.handle(message));
    view.onDidChangeVisibility(() => {
      if (view.visible) void this.refresh();
    });
  }

  async refresh(): Promise<void> {
    if (!this.view?.visible) return;
    this.post({ type: "state", state: await readState() });
  }

  private async handle(message: WebviewToHost): Promise<void> {
    switch (message.type) {
      case "ready":
      case "refresh":
        return this.refresh();
      case "create-draft":
        return this.run("create-draft", async (git) => {
          await new Drafts(git).create(message.title, { prefix: branchPrefix() });
        });
      case "save-version":
        return this.run("save-version", async (git) => {
          await new Drafts(git).saveVersion(message.message);
        });
      case "open-file": {
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) return;
        await vscode.window.showTextDocument(vscode.Uri.joinPath(folder.uri, message.path), {
          preview: true,
        });
        return;
      }
    }
  }

  /** Runs an operation, reports how it went to the webview, then refreshes. */
  private async run(operation: Operation, action: (git: NodeGitRunner) => Promise<void>) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    try {
      if (!folder) throw new Error("Open the folder of a project first.");
      await action(new NodeGitRunner(folder.uri.fsPath));
      this.post({ type: "operation-result", operation, ok: true });
    } catch (error) {
      this.post({ type: "operation-result", operation, ok: false, error: describeError(error) });
    }
    await this.refresh();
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
      branchPrefix: branchPrefix(),
      ...status,
    };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

function branchPrefix(): string {
  return vscode.workspace.getConfiguration("folio").get<string>("branchPrefix", "feature/");
}

/** Turns a failure into a sentence a non-engineer can act on. */
function describeError(error: unknown): string {
  if (error instanceof DraftError) return error.message;
  if (error instanceof GitCommandError) {
    if (/Please tell me who you are|empty ident/.test(error.result.stderr)) {
      return "Git doesn't know your name and email yet, so it can't sign your versions. Ask a colleague to help you set them up once.";
    }
    if (/hook/i.test(error.result.stderr)) {
      return `A check configured in this repository stopped the save: ${error.result.stderr.trim()}`;
    }
    return `Folio couldn't finish this. Nothing was lost. Details: ${error.result.stderr.trim() || error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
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
