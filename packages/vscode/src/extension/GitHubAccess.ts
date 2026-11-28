import * as vscode from "vscode";
import { GitHub, parseGitHubRemote, type GitHubRepo, type GitRunner } from "@folio/core";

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
   * Credentials for `git push` over HTTPS, passed through the environment so
   * the token never appears in a command line. SSH remotes use the user's keys.
   */
  async pushEnv(remoteUrl: string): Promise<Record<string, string> | undefined> {
    if (!/^https:\/\//i.test(remoteUrl)) return undefined;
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
