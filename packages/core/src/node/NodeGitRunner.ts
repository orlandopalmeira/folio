import { spawn } from "node:child_process";
import { GitCommandError, type GitResult, type GitRunOptions, type GitRunner } from "../git/GitRunner.js";

/** Runs the real `git` CLI with Node's child_process, inside one working directory. */
export class NodeGitRunner implements GitRunner {
  constructor(
    private readonly cwd: string,
    private readonly gitPath = "git",
  ) {}

  run(args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.gitPath, args, {
        cwd: this.cwd,
        env: {
          ...process.env,
          // Never block on an interactive prompt (editor, credentials, pager).
          GIT_TERMINAL_PROMPT: "0",
          GIT_EDITOR: "true",
          GIT_PAGER: "cat",
          LC_ALL: "C",
          ...options.env,
        },
        // Only open stdin when there is something to send; otherwise git gets
        // no stdin at all and can never block waiting for it.
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      // stdout and stderr are always piped (see stdio above), so they exist.
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        const result: GitResult = { stdout, stderr, exitCode: code ?? -1 };
        if (result.exitCode !== 0 && !options.allowFailure) {
          reject(new GitCommandError(args, result));
        } else {
          resolve(result);
        }
      });

      if (child.stdin) {
        // git may exit before reading all of its input: a closed pipe surfaces
        // as EPIPE on Unix and EOF on Windows. That is not a failure of the
        // command itself: its exit code decides the outcome.
        child.stdin.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "EPIPE" && error.code !== "EOF") reject(error);
        });
        child.stdin.end(options.input);
      }
    });
  }
}
