import { existsSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import * as vscode from "vscode";
import {
  Combine,
  CombineError,
  DraftError,
  Drafts,
  GitCommandError,
  GitHubError,
  MAX_TITLE_LENGTH,
  MINIMUM_GIT_VERSION,
  Publish,
  PublishError,
  Repository,
  SafetyPoints,
  SignedInGitRunner,
  Sync,
  isHttpsAuthFailure,
  isNetworkFailure,
  isSshFailure,
  SyncError,
  fetchRemote,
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
  /** GitHub answered, but this account can't see the repository (or SSO blocks it). */
  private noAccess = false;
  /** Choices waiting for the user after a sync with clashes. */
  private plan: CombinePlan | null = null;
  private lastFetch = 0;
  private readonly github = new GitHubAccess();
  /** Last known pull request, and the branch it belongs to. */
  private pullRequest: { branch: string; pr: PullRequest | null } | null = null;
  /** Operations run one at a time: git can't do two things in one repository at once. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The background check in progress, shared by anyone who asks for one meanwhile. */
  private fetching: Promise<void> | null = null;
  /** A refresh waiting its turn, shared by every refresh asked for meanwhile. */
  private refreshing: Promise<void> | null = null;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");

    view.webview.options = { enableScripts: true, localResourceRoots: [webviewRoot] };
    view.webview.html = renderHtml(view.webview, webviewRoot);

    view.webview.onDidReceiveMessage((message: WebviewToHost) => {
      // Nothing the webview sends may crash the extension host.
      this.handle(message).catch((error: unknown) => {
        void vscode.window.showErrorMessage(`Folio: ${describeError(error)}`);
      });
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) void this.refresh();
    });
  }

  /**
   * Reads the state in the queue, like any operation: read halfway through a
   * sync, the rebase looked interrupted and the panel offered to undo it.
   * Refreshes asked for while one waits (every file a sync touches) share it.
   */
  async refresh(): Promise<void> {
    if (!this.view?.visible) return;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.exclusive(async () => {
      this.refreshing = null;
      const state = await readState(this.offline, this.needsSignIn, this.noAccess, this.lastFetch || null);
      if (state.kind === "ready") {
        const known = this.pullRequest?.branch === state.branch ? this.pullRequest.pr : null;
        state.pullRequest = known;
        // A plan is only valid for the draft it was made for: if the user switched
        // branches or saved a version outside Folio, drop it rather than fail at Finish.
        if (this.plan && this.plan.head !== state.head) this.setPlan(null);
      }
      this.post({ type: "state", state });
    });
    return this.refreshing;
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
          const draft = await new Drafts(git).create(message.title, { prefix: branchPrefix() });
          const notes: string[] = [];
          if (!draft.fromLatest) {
            notes.push("It starts from your copy, which may not have the latest published changes: use \"Get latest changes\" when you can.");
          }
          return notes.length > 0 ? `Draft "${draft.branch}" created. ${notes.join(" ")}` : undefined;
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
        // Only answers to this plan's questions, and only "mine" or "theirs".
        const answers: Record<string, "mine" | "theirs"> = {};
        for (const conflict of plan.conflicts) {
          const side = message.answers[conflict.id];
          if (side === "mine" || side === "theirs") answers[conflict.id] = side;
        }
        return this.run("combine", async (git) => {
          try {
            await new Combine(git).finish(plan, answers);
            this.setPlan(null);
          } catch (error) {
            if (error instanceof CombineError && error.code === "changed-meanwhile") this.setPlan(null);
            throw error;
          }
        }, "Done. Your draft now has your changes and the published ones.");
      }
      case "sign-in":
        return this.signIn();
      case "abort-operation":
        return this.run(
          "abort",
          async (git) => {
            // Keep a copy of the half-done state too, just in case.
            await new SafetyPoints(git).create("before-discard").catch(() => undefined);
            await new Repository(git).abortOperation();
          },
          "Undone. Your files are back as they were before that update started.",
        );
      case "open-pr-form":
        return this.openPullRequestForm();
      case "create-pr":
        return this.run(
          "create-pr",
          async (git) => {
            // Check everything GitHub would refuse before changing anything.
            const title = message.title.trim();
            if (title.length === 0) throw new Error("Give the pull request a title.");
            if (title.length > MAX_TITLE_LENGTH) {
              throw new Error(`The title is too long for GitHub (at most ${MAX_TITLE_LENGTH} characters). Put the details in the description.`);
            }
            const remote = await this.github.remote(git);
            const client = await this.github.client(true);
            if (!remote || !client) throw new Error("Sign in to GitHub to create a pull request.");
            const publish = new Publish(git);
            // A failed send puts the versions back as they were.
            if (message.combine) await publish.combineAndSend();
            else await publish.send();
            const info = await publish.info();
            if (!info) throw new Error("Open a draft first.");
            try {
              const pr = await client.github.createPullRequest(remote.repo, {
                title,
                body: message.body.trim(),
                head: info.branch,
                base: info.published,
                reviewers: message.reviewers,
              });
              this.pullRequest = { branch: info.branch, pr };
              if (pr.reviewerProblem) {
                return `Pull request created, but GitHub didn't accept the reviewers you chose (${pr.reviewerProblem}). You can add them on GitHub.`;
              }
            } catch (error) {
              // The draft already has an open pull request: show that one.
              if (error instanceof GitHubError && error.status === 422 && /already exists/i.test(error.message)) {
                await this.loadPullRequest(git, false);
                return "This draft already had a pull request, which now has your latest versions.";
              }
              throw error;
            }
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
        const root = await this.root().catch(() => null);
        if (!root) return;
        // Only files inside the repository, and only ones that exist.
        const target = resolve(root, message.path);
        const inside = relative(root, target);
        if (inside.startsWith("..") || isAbsolute(inside) || !existsSync(target)) return;
        await vscode.window.showTextDocument(vscode.Uri.file(target), { preview: true });
        return;
      }
      case "run-command":
        await vscode.commands.executeCommand(
          message.command === "clone" ? "git.clone" : "workbench.action.files.openFolder",
        );
        return;
    }
  }

  /**
   * Downloads what others published, at most every `minInterval` ms, so the
   * panel can say whether the draft is up to date. Never changes any file.
   */
  async fetch(minInterval = 0): Promise<void> {
    if (this.fetching) return this.fetching;
    if (Date.now() - this.lastFetch < minInterval) return;
    this.fetching = this.exclusive(async () => {
      const git = await this.git().catch(() => null);
      if (!git) return;
      this.lastFetch = Date.now();
      const result = await fetchRemote(git);
      const failed = result.exitCode !== 0;
      const reached = failed && !isNetworkFailure(result.stderr);
      // GitHub answers "not found" (private repository) or 403 (SSO, blocked)
      // when the account is signed in but can't see it: signing in again won't help.
      this.noAccess = reached && isNoAccess(result.stderr);
      this.needsSignIn =
        reached && !this.noAccess && (isHttpsAuthFailure(result.stderr) || isSshFailure(result.stderr));
      this.offline = failed && !this.needsSignIn && !this.noAccess;
      if (!failed) await this.loadPullRequest(git, false).catch(() => undefined);
    }).finally(() => {
      this.fetching = null;
    });
    await this.fetching;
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
    try {
      const git = await this.git();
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
    try {
      const git = await this.git();
      const result = await this.exclusive(() => new Sync(git).sync());
      this.offline = false;
      this.needsSignIn = false;
      this.noAccess = false;
      this.lastFetch = Date.now();
      if (result.kind === "conflict") {
        // Nothing changed yet: the user answers the plan's questions first.
        this.setPlan(result.plan);
        this.post({ type: "operation-result", operation: "sync", ok: true });
      } else {
        const notice = result.kind === "up-to-date" ? "Already up to date." : "Your draft now has the latest changes.";
        this.post({ type: "operation-result", operation: "sync", ok: true, notice });
      }
    } catch (error) {
      let message = describeError(error);
      if (error instanceof SyncError && error.code === "offline") {
        // Tell "can't reach GitHub" apart from "GitHub wants you to sign in".
        await this.fetch();
        if (this.needsSignIn) message = "GitHub needs you to sign in. Use \"Sign in to GitHub\" at the top.";
        if (this.noAccess) message = NO_ACCESS;
      }
      this.post({ type: "operation-result", operation: "sync", ok: false, error: message });
    }
    await this.refresh();
  }

  private setPlan(plan: CombinePlan | null): void {
    this.plan = plan;
    this.post({ type: "combine-plan", plan });
  }

  /**
   * Runs an operation (one at a time), reports how it went to the webview,
   * then refreshes. The action may return a notice that replaces the default.
   */
  private async run(
    operation: Operation,
    action: (git: GitRunner) => Promise<string | void>,
    notice?: string,
  ) {
    try {
      const git = await this.git();
      const custom = await this.exclusive(() => action(git));
      const text = custom || notice;
      this.post({ type: "operation-result", operation, ok: true, ...(text ? { notice: text } : {}) });
    } catch (error) {
      this.post({ type: "operation-result", operation, ok: false, error: describeError(error) });
    }
    await this.refresh();
  }

  /** Runs `task` after every operation already queued, and before any queued later. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /**
   * The repository's top folder. The user may have opened a sub-folder of it;
   * git paths (changed files, safety points) are relative to the top.
   */
  private async root(): Promise<string> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) throw new Error("Open the folder of a project first.");
    return repositoryRoot(folder.uri.fsPath);
  }

  /** Git for the repository, signed in to GitHub for network commands. */
  private async git(): Promise<GitRunner> {
    return new SignedInGitRunner(new NodeGitRunner(await this.root()), this.github.token);
  }

  private post(message: HostToWebview): void {
    void this.view?.webview.postMessage(message);
  }
}

const NO_ACCESS =
  "Your GitHub account can't open this repository. Ask its owners for access, or sign in to VS Code with the account that has it.";

function isNoAccess(stderr: string): boolean {
  return /Repository not found|repository '.*' not found|returned error: 403|Permission to \S+ denied/i.test(stderr);
}

async function readState(
  offline: boolean,
  needsSignIn: boolean,
  noAccess: boolean,
  lastChecked: number | null,
): Promise<FolioState> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return { kind: "no-folder" };

  try {
    const probe = new NodeGitRunner(folder.uri.fsPath);
    const problem = await checkGit(probe);
    if (problem) return problem;
    const inside = await probe.run(["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
    if (/dubious ownership/i.test(inside.stderr)) {
      // A shared or network folder owned by another account: git refuses to work in it.
      return {
        kind: "error",
        message:
          "Git doesn't trust this folder because it belongs to another account on this computer (common for shared or network folders). Ask whoever helps you with Git to mark it as safe.",
      };
    }
    if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") return { kind: "not-a-repository" };

    const root = await repositoryRoot(folder.uri.fsPath);
    const git = new NodeGitRunner(root);
    const repo = new Repository(git);
    const [status, defaultBranch, sync, draft, remote, head] = await Promise.all([
      repo.status(),
      repo.defaultBranch(),
      new Sync(git).status(),
      new Publish(git).info(),
      new GitHubAccess().remote(git),
      git.run(["rev-parse", "--verify", "--quiet", "HEAD"], { allowFailure: true }),
    ]);
    return {
      kind: "ready",
      repositoryName: basename(root),
      defaultBranch,
      branchPrefix: branchPrefix(),
      sync,
      offline,
      needsSignIn,
      noAccess,
      draft,
      githubRepo: remote ? `${remote.repo.owner}/${remote.repo.repo}` : null,
      pullRequest: null,
      head: head.stdout.trim() || null,
      lastChecked,
      ...status,
    };
  } catch (error) {
    return { kind: "error", message: describeError(error) };
  }
}

const roots = new Map<string, string>();

/** The top folder of the repository containing `folder` (cached). */
async function repositoryRoot(folder: string): Promise<string> {
  const known = roots.get(folder);
  if (known) return known;
  const result = await new NodeGitRunner(folder).run(["rev-parse", "--show-toplevel"]);
  const root = result.stdout.trim();
  roots.set(folder, root);
  return root;
}

let gitChecked: FolioState | null | undefined;

/** Folio needs git, recent enough for in-memory merges. Checked once. */
async function checkGit(git: NodeGitRunner): Promise<FolioState | null> {
  if (gitChecked !== undefined) return gitChecked;
  try {
    const [major, minor, patch] = await new Repository(git).gitVersion();
    const [needMajor, needMinor] = MINIMUM_GIT_VERSION;
    gitChecked =
      major > needMajor || (major === needMajor && minor >= needMinor)
        ? null
        : {
            kind: "error",
            message: `Folio needs Git ${needMajor}.${needMinor} or newer, and this computer has ${major}.${minor}.${patch}. Ask your IT team to update Git.`,
          };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    gitChecked = {
      kind: "error",
      message: "Folio needs Git, which isn't installed on this computer (or VS Code can't find it). Install it from git-scm.com, then reload VS Code.",
    };
  }
  return gitChecked;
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
    return `GitHub didn't accept this: ${error.message.replace(/^Validation Failed:\s*/i, "")}`;
  }
  if (error instanceof GitCommandError) {
    if (/Please tell me who you are|empty ident/.test(error.result.stderr)) {
      return "Git doesn't know your name and email yet, so it can't sign your versions. Ask a colleague to help you set them up once.";
    }
    if (/hook/i.test(error.result.stderr)) {
      return `A check configured in this repository stopped the save: ${error.result.stderr.trim()}`;
    }
    const detail = error.result.stderr.trim().split("\n").find((line) => line.trim()) ?? error.message;
    return `Folio couldn't finish this. Nothing was lost; you can try again. (Details for whoever helps you: ${detail})`;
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
