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
          ...inheritedEnv(),
          // Never block on an interactive prompt (editor, credentials, pager).
          GIT_TERMINAL_PROMPT: "0",
          GIT_EDITOR: "true",
          GIT_PAGER: "cat",
          LC_ALL: "C",
          // Background reads (status) must never take locks the user's own
          // commands need: they would fail with "index.lock exists".
          GIT_OPTIONAL_LOCKS: "0",
          ...options.env,
        },
        // Only open stdin when there is something to send; otherwise git gets
        // no stdin at all and can never block waiting for it.
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });

      const chunks: Buffer[] = [];
      let stderr = "";
      // stdout and stderr are always piped (see stdio above), so they exist.
      // stdout is collected as bytes and decoded once, so multi-byte
      // characters split across chunks stay intact.
      child.stdout!.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      let settled = false;
      const settle = (code: number | null, timedOut: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (timedOut) stderr += `\nfolio: timed out after ${options.timeoutMs} ms, git was stopped`;
        const bytes = Buffer.concat(chunks);
        const result: GitResult = {
          stdout: bytes.toString("utf8"),
          stderr,
          exitCode: timedOut ? -1 : (code ?? -1),
          ...(options.binary ? { stdoutBytes: new Uint8Array(bytes) } : {}),
        };
        if (result.exitCode !== 0 && !options.allowFailure) {
          reject(new GitCommandError(args, result));
        } else {
          resolve(result);
        }
      };
      // On timeout, answer right away: a helper git started (ssh, a hook) may
      // keep the pipes open long after git itself is gone.
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              child.kill();
              child.stdout?.destroy();
              child.stderr?.destroy();
              settle(null, true);
            }, options.timeoutMs);
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => settle(code, false));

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

/**
 * The user's environment minus variables that would point git at another
 * repository or index than the folder Folio works on.
 */
function inheritedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE", "GIT_COMMON_DIR"]) {
    delete env[name];
  }
  return env;
}
