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
  /** Data written to the command's stdin (bytes are written as they are). */
  input?: string | Uint8Array;
  /**
   * Also return stdout as raw bytes (`GitResult.stdoutBytes`). Needed to read
   * file contents that may not be UTF-8: decoding them as text would replace
   * every byte it doesn't understand.
   */
  binary?: boolean;
  /**
   * Stop waiting after this many milliseconds: the command is killed and the
   * result has exit code -1 and a "timed out" message.
   */
  timeoutMs?: number;
  /** Extra environment variables for this command (e.g. GIT_INDEX_FILE). */
  env?: Readonly<Record<string, string>>;
}

export interface GitResult {
  stdout: string;
  /** Raw stdout, only when the command was run with `binary: true`. */
  stdoutBytes?: Uint8Array;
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
