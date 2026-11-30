import { GitCommandError, type GitResult, type GitRunOptions, type GitRunner } from "../git/GitRunner.js";

/** How long a network command may take before Folio gives up on it. */
export const NETWORK_TIMEOUT_MS = 120_000;

/** Git commands that talk to the remote. */
const NETWORK_COMMANDS = new Set(["fetch", "push", "pull", "ls-remote"]);

export type RemoteKind = "https" | "ssh" | "other";

/** Whether a remote URL points to github.com over HTTPS, over SSH, or elsewhere. */
export function githubRemoteKind(url: string): RemoteKind {
  if (/^https:\/\/([^@/]+@)?github\.com\//i.test(url)) return "https";
  if (/^(git@github\.com:|ssh:\/\/git@(ssh\.)?github\.com(:\d+)?\/)/i.test(url)) return "ssh";
  return "other";
}

/** True when git couldn't reach the server at all (no network, DNS, timeout). */
export function isNetworkFailure(stderr: string): boolean {
  return /Could not resolve host|Could not resolve hostname|Temporary failure in name resolution|ssh: connect to host|Connection (timed out|refused|reset)|Network is unreachable|No route to host|Failed to connect|Operation timed out|unable to access .*: (Could not|Failed|Operation)|folio: timed out/i.test(
    stderr,
  );
}

/**
 * True when GitHub refused the SSH key (as opposed to the network failing).
 * Git prints "Could not read from remote repository" after any SSH failure, so
 * it only counts when nothing points at the network.
 */
export function isSshFailure(stderr: string): boolean {
  if (isNetworkFailure(stderr)) return false;
  return /Permission denied \(publickey|Host key verification failed|Could not read from remote repository|read_passphrase|no such identity/i.test(
    stderr,
  );
}

/** True when git failed because HTTPS had no (valid) credentials. */
export function isHttpsAuthFailure(stderr: string): boolean {
  return /could not read Username|Authentication failed|terminal prompts disabled|Invalid username or (password|token)|returned error: 40[13]/i.test(
    stderr,
  );
}

/**
 * Environment that makes git authenticate to github.com over HTTPS with
 * `token`, without it ever appearing in a command line or in any config file.
 * With `viaHttps`, SSH URLs to github.com are rewritten to HTTPS for this one
 * command, so a repository cloned over SSH works even without SSH keys.
 */
export function githubAuthEnv(token: string, options: { viaHttps?: boolean } = {}): Record<string, string> {
  const entries: [string, string][] = [
    ["http.https://github.com/.extraheader", `Authorization: Basic ${base64(`x-access-token:${token}`)}`],
  ];
  if (options.viaHttps) {
    entries.push(["url.https://github.com/.insteadOf", "git@github.com:"]);
    entries.push(["url.https://github.com/.insteadOf", "ssh://git@github.com/"]);
    entries.push(["url.https://github.com/.insteadOf", "ssh://git@ssh.github.com:443/"]);
    entries.push(["url.https://github.com/.insteadOf", "ssh://git@github.com:22/"]);
  }
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Supplies a GitHub token if the user is signed in; never prompts. */
export type TokenProvider = () => Promise<string | undefined>;

/**
 * Wraps a GitRunner so network commands to github.com work however the
 * repository was cloned:
 *
 * - HTTPS: the user's GitHub token is added (no credential helper needed).
 * - SSH: the user's own SSH setup is tried first; if SSH fails and a token
 *   is available, the same command is retried over HTTPS with it.
 *
 * Nothing is written to the repository's configuration.
 */
export class SignedInGitRunner implements GitRunner {
  constructor(
    private readonly inner: GitRunner,
    private readonly token: TokenProvider,
    private readonly remoteName = "origin",
  ) {}

  async run(args: readonly string[], rawOptions: GitRunOptions = {}): Promise<GitResult> {
    if (!NETWORK_COMMANDS.has(args[0] ?? "")) return this.inner.run(args, rawOptions);
    // A stalled connection must never hang Folio: give up and report "offline".
    const options: GitRunOptions = { timeoutMs: NETWORK_TIMEOUT_MS, ...rawOptions };

    const kind = await this.remoteKind();
    if (kind === "https") {
      const token = await this.token();
      return this.inner.run(args, token ? withEnv(options, githubAuthEnv(token)) : options);
    }
    if (kind !== "ssh") return this.inner.run(args, options);

    const first = await this.inner.run(args, { ...options, allowFailure: true });
    if (first.exitCode === 0 || !isSshFailure(first.stderr)) return this.settle(args, options, first);
    const token = await this.token();
    if (!token) return this.settle(args, options, first);
    return this.inner.run(args, withEnv(options, githubAuthEnv(token, { viaHttps: true })));
  }

  private async remoteKind(): Promise<RemoteKind> {
    const result = await this.inner.run(["remote", "get-url", this.remoteName], { allowFailure: true });
    return result.exitCode === 0 ? githubRemoteKind(result.stdout.trim()) : "other";
  }

  /** Returns the first attempt's result, or throws it if the caller didn't allow failure. */
  private settle(args: readonly string[], options: GitRunOptions, result: GitResult): GitResult {
    if (result.exitCode === 0 || options.allowFailure) return result;
    throw new GitCommandError(args, result);
  }
}

function withEnv(options: GitRunOptions, env: Record<string, string>): GitRunOptions {
  return { ...options, env: { ...options.env, ...env } };
}
