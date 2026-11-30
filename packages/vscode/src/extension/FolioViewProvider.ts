import { basename } from "node:path";
import * as vscode from "vscode";
import {
  Combine,
  CombineError,
  DraftError,
  Drafts,
  GitCommandError,
  GitHubError,
  Publish,
  PublishError,
  Repository,
  SignedInGitRunner,
  Sync,
  isHttpsAuthFailure,
  isSshFailure,
  SyncError,
  type CombinePlan,
  type GitRunner,
  type PullRequest,
} from "@folio/core";
import { NodeGitRunner } from "@folio/core/node";
import type { FolioState, HostToWebview, Operation, WebviewToHost } from "../shared/messages.js";
import { GitHubAccess } from "./GitHubAccess.js";

export class FolioViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "folio.home";

  private view: vscode.WebviewView | undefined;
  private offline = false;
  /** GitHub refused the connection: the user needs to sign in (or set up SSH). */
  private needsSignIn = false;
  /** Choices waiting for the user after a sync with clashes. */
  private plan: CombinePlan | null = null;
  private lastFetch = 0;
  private readonly github = new GitHubAccess();
  /** Last known pull request, and the branch it belongs to. */
  private pullRequest: { branch: string; pr: PullRequest | null } | null = null;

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
    const state = await readState(this.offline, this.needsSignIn);
    if (state.kind === "ready") {
      const known = this.pullRequest?.branch === state.branch ? this.pullRequest.pr : null;
      state.pullRequest = known;
    }
    this.post({ type: "state", state });
  }

  private async handle(message: WebviewToHost): Promise<void> {
    switch (message.type) {
      case "ready":
        await this.refresh();
        this.post({ type: "combine-plan", plan: this.plan });
        return this.fetch(60_000);
      case "refresh":
        await this.refresh();
        return this.fetch();
      case "create-draft":
        return this.run("create-draft", async (git) => {
          await new Drafts(git).create(message.title, { prefix: branchPrefix() });
        });
      case "save-version":
        return this.run("save-version", async (git) => {
          await new Drafts(git).saveVersion(message.message);
        });
      case "sync":
        return this.sync();
      case "cancel-combine":
        return this.setPlan(null);
      case "finish-combine": {
        const plan = this.plan;
        if (!plan) return;
        return this.run("combine", async (git) => {
          try {
            await new Combine(git).finish(plan, message.answers);
            this.setPlan(null);
          } catch (error) {
            if (error instanceof CombineError && error.code === "changed-meanwhile") this.setPlan(null);
            throw error;
          }
        }, "Done. Your draft now has your changes and the published ones.");
      }
      case "sign-in":
        return this.signIn();
      case "open-pr-form":
        return this.openPullRequestForm();
      case "create-pr":
        return this.run(
          "create-pr",
          async (git) => {
            const remote = await this.github.remote(git);
            const client = await this.github.client(true);
            if (!remote || !client) throw new Error("Sign in to GitHub to create a pull request.");
            const publish = new Publish(git);
            if (message.combine) await publish.combineVersions();
            await publish.send();
            const info = await publish.info();
            if (!info) throw new Error("Open a draft first.");
            const pr = await client.github.createPullRequest(remote.repo, {
              title: message.title.trim(),
              body: message.body.trim(),
              head: info.branch,
              base: info.published,
              reviewers: message.reviewers,
            });
            this.pullRequest = { branch: info.branch, pr };
          },
          "Pull request created. Your colleagues can now review it.",
        );
      case "send-draft":
        return this.run(
          "send-draft",
          async (git) => {
            const remote = await this.github.remote(git);
            if (!remote) throw new Error("This folder isn't connected to GitHub.");
            await new Publish(git).send();
            await this.loadPullRequest(git, false);
          },
          "The pull request now has your latest versions.",
        );
      case "open-url":
        if (/^https:\/\/github\.com\//.test(message.url)) {
          await vscode.env.openExternal(vscode.Uri.parse(message.url));
        }
        return;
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

  /**
   * Downloads what others published, at most every `minInterval` ms, so the
   * panel can say whether the draft is up to date. Never changes any file.
   */
  async fetch(minInterval = 0): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || Date.now() - this.lastFetch < minInterval) return;
    this.lastFetch = Date.now();
    const git = this.git(folder);
    const result = await git.run(["fetch", "--quiet", "--prune", "origin"], { allowFailure: true });
    this.needsSignIn = result.exitCode !== 0 && (isHttpsAuthFailure(result.stderr) || isSshFailure(result.stderr));
    this.offline = result.exitCode !== 0 && !this.needsSignIn;
    if (result.exitCode === 0) await this.loadPullRequest(git, false).catch(() => undefined);
    await this.refresh();
  }

  /** Asks the user to sign in to GitHub in VS Code, then checks GitHub again. */
  private async signIn(): Promise<void> {
    if (await this.github.session(true)) await this.fetch();
  }

  /** Looks up the current draft's pull request. Never asks the user to sign in. */
  private async loadPullRequest(git: GitRunner, interactive: boolean): Promise<void> {
    const branch = await new Repository(git).currentBranch();
    const remote = await this.github.remote(git);
    if (!branch || !remote) return;
    const client = await this.github.client(interactive);
    if (!client) return;
    this.pullRequest = { branch, pr: await client.github.findPullRequest(remote.repo, branch) };
  }

  private async openPullRequestForm(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    const git = this.git(folder);
    try {
      const remote = await this.github.remote(git);
      if (!remote) throw new Error("This folder isn't connected to a GitHub repository.");
      const client = await this.github.client(true);
      if (!client) throw new Error("Sign in to GitHub to create a pull request.");
      const publish = new Publish(git);
      const [text, info, people] = await Promise.all([
        publish.suggestedText(),
        publish.info(),
        client.github.reviewers(remote.repo, client.login).catch(() => []),
      ]);
      if (!info || info.versions === 0) throw new Error("Save a version before creating a pull request.");
      this.post({ type: "pr-form", form: { ...text, versions: info.versions, people } });
      this.post({ type: "operation-result", operation: "open-pr-form", ok: true });
    } catch (error) {
      this.post({ type: "operation-result", operation: "open-pr-form", ok: false, error: describeError(error) });
    }
  }

  private async sync(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    try {
      const result = await new Sync(this.git(folder)).sync();
      this.offline = false;
      this.needsSignIn = false;
      this.lastFetch = Date.now();
      if (result.kind === "conflict") {
        // Nothing changed yet: the user answers the plan's questions first.
        this.setPlan(result.plan);
        this.post({ type: "operation-result", operation: "sync", ok: true });
      } else {
        const notice = result.kind === "up-to-date" ? "Already up to date." : "Synced with the published version.";
        this.post({ type: "operation-result", operation: "sync", ok: true, notice });
      }
    } catch (error) {
      let message = describeError(error);
      if (error instanceof SyncError && error.code === "offline") {
        // Tell "can't reach GitHub" apart from "GitHub wants you to sign in".
        await this.fetch();
        if (this.needsSignIn) message = "GitHub needs you to sign in. Use \"Sign in to GitHub\" at the top.";
      }
      this.post({ type: "operation-result", operation: "sync", ok: false, error: message });
    }
    await this.refresh();
  }

  private setPlan(plan: CombinePlan | null): void {
    this.plan = plan;
    this.post({ type: "combine-plan", plan });
  }

  /** Runs an operation, reports how it went to the webview, then refreshes. */
  private async run(
    operation: Operation,
    action: (git: GitRunner) => Promise<void>,
    notice?: string,
  ) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    try {
      if (!folder) throw new Error("Open the folder of a project first.");
      await action(this.git(folder));
      this.post({ type: "operation-result", operation, ok: true, ...(notice ? { notice } : {}) });
    } catch (error) {
      this.post({ type: "operation-result", operation, ok: false, error: describeError(error) });
    }
    await this.refresh();
  }

  /** Git for the open folder, signed in to GitHub for network commands. */
  private git(folder: vscode.WorkspaceFolder): GitRunner {
    return new SignedInGitRunner(new NodeGitRunner(folder.uri.fsPath), this.github.token);
  }

  private post(message: HostToWebview): void {
    void this.view?.webview.postMessage(message);
  }
}

async function readState(offline: boolean, needsSignIn: boolean): Promise<FolioState> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return { kind: "no-folder" };

  const git = new NodeGitRunner(folder.uri.fsPath);
  const inside = await git.run(["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
  if (inside.exitCode !== 0) return { kind: "not-a-repository" };

  try {
    const repo = new Repository(git);
    const [status, defaultBranch, sync, draft, remote] = await Promise.all([
      repo.status(),
      repo.defaultBranch(),
      new Sync(git).status(),
      new Publish(git).info(),
      new GitHubAccess().remote(git),
    ]);
    return {
      kind: "ready",
      repositoryName: basename(folder.uri.fsPath),
      defaultBranch,
      branchPrefix: branchPrefix(),
      sync,
      offline,
      needsSignIn,
      draft,
      githubRepo: remote ? `${remote.repo.owner}/${remote.repo.repo}` : null,
      pullRequest: null,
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
  if (
    error instanceof DraftError ||
    error instanceof SyncError ||
    error instanceof CombineError ||
    error instanceof PublishError
  ) {
    return error.message;
  }
  if (error instanceof GitHubError) {
    if (error.status === 401) return "Your GitHub sign-in expired. Try again to sign in.";
    if (error.status === 403 || error.status === 404) {
      return "GitHub didn't let your account do this in this repository. Ask for access to it.";
    }
    return `GitHub refused this: ${error.message}`;
  }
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
