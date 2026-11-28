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
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        const result: GitResult = { stdout, stderr, exitCode: code ?? -1 };
        if (result.exitCode !== 0 && !options.allowFailure) {
          reject(new GitCommandError(args, result));
        } else {
          resolve(result);
        }
      });

      child.stdin.end(options.input ?? "");
    });
  }
}
