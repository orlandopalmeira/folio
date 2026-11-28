/**
 * The only boundary between Folio's core and the outside world.
 *
 * The core never spawns processes or touches the filesystem directly: it asks a
 * GitRunner to execute git commands. A Node implementation lives in
 * `@folio/core/node`; other environments (browser, tests) can provide their own.
 *
 * Implementations must run git with the C locale (LC_ALL=C): the core reads a
 * few of git's human-readable messages, which are translated otherwise.
 */
export interface GitRunner {
  run(args: readonly string[], options?: GitRunOptions): Promise<GitResult>;
}

export interface GitRunOptions {
  /** When true, a non-zero exit code is returned instead of thrown. */
  allowFailure?: boolean;
  /** Data written to the command's stdin. */
  input?: string;
  /** Extra environment variables for this command (e.g. GIT_INDEX_FILE). */
  env?: Readonly<Record<string, string>>;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export class GitCommandError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly result: GitResult,
  ) {
    super(`git ${args.join(" ")} failed with exit code ${result.exitCode}: ${result.stderr.trim()}`);
    this.name = "GitCommandError";
  }
}
