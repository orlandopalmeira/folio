import * as vscode from "vscode";
import {
  GitHub,
  parseGitHubRemote,
  type GitHubRepo,
  type GitResult,
  type GitRunOptions,
  type GitRunner,
} from "@folio/core";

/** Scope needed to push and open pull requests in private repositories. */
const SCOPES = ["repo"];

/**
 * GitHub access through the account the user already signed in with in
 * VS Code: no tokens to create, no CLI to install.
 */
export class GitHubAccess {
  /** Signs in silently, or (when `interactive`) asks the user once. */
  async session(interactive: boolean): Promise<vscode.AuthenticationSession | undefined> {
    try {
      return await vscode.authentication.getSession(
        "github",
        SCOPES,
        interactive ? { createIfNone: true } : { silent: true },
      );
    } catch {
      return undefined; // The user dismissed the sign-in.
    }
  }

  async client(interactive: boolean): Promise<{ github: GitHub; login: string } | null> {
    const session = await this.session(interactive);
    return session ? { github: new GitHub(session.accessToken), login: session.account.label } : null;
  }

  async remote(git: GitRunner): Promise<{ url: string; repo: GitHubRepo } | null> {
    const result = await git.run(["remote", "get-url", "origin"], { allowFailure: true });
    const url = result.stdout.trim();
    const repo = result.exitCode === 0 ? parseGitHubRemote(url) : null;
    return repo ? { url, repo } : null;
  }

  /**
   * Credentials for git's network commands over HTTPS, passed through the
   * environment so the token never appears in a command line. Without them a
   * private repository cloned by VS Code (whose own credentials only reach
   * VS Code's git) can't be fetched or pushed. SSH remotes use the user's keys.
   */
  async networkEnv(remoteUrl: string): Promise<Record<string, string> | undefined> {
    if (!/^https:\/\/([^@/]+@)?github\.com\//i.test(remoteUrl)) return undefined;
    const session = await this.session(false);
    if (!session) return undefined;
    const basic = Buffer.from(`x-access-token:${session.accessToken}`).toString("base64");
    return {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    };
  }
}

/** Git commands that talk to GitHub. */
const NETWORK_COMMANDS = new Set(["fetch", "push", "pull", "ls-remote"]);

/**
 * A GitRunner that signs git's network commands in with the user's VS Code
 * GitHub account (when the remote is HTTPS). Everything else passes through.
 */
export class SignedInGitRunner implements GitRunner {
  constructor(
    private readonly inner: GitRunner,
    private readonly access: GitHubAccess,
  ) {}

  async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
    if (!NETWORK_COMMANDS.has(args[0] ?? "")) return this.inner.run(args, options);
    const remote = await this.access.remote(this.inner);
    const env = remote ? await this.access.networkEnv(remote.url) : undefined;
    return this.inner.run(args, env ? { ...options, env: { ...options.env, ...env } } : options);
  }
}
