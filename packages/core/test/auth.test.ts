import { describe, expect, it } from "vitest";
import {
  GitCommandError,
  SignedInGitRunner,
  githubAuthEnv,
  githubRemoteKind,
  isHttpsAuthFailure,
  isNetworkFailure,
  isSshFailure,
  type GitResult,
  type GitRunOptions,
  type GitRunner,
} from "../src/index.js";

describe("githubRemoteKind", () => {
  it.each([
    ["https://github.com/o/r.git", "https"],
    ["https://ana@github.com/o/r.git", "https"],
    ["git@github.com:o/r.git", "ssh"],
    ["ssh://git@github.com/o/r.git", "ssh"],
    ["ssh://git@ssh.github.com:443/o/r.git", "ssh"],
    ["ssh://git@github.com:22/o/r.git", "ssh"],
    ["https://gitlab.com/o/r.git", "other"],
    ["/tmp/remote.git", "other"],
  ])("%s is %s", (url, kind) => {
    expect(githubRemoteKind(url)).toBe(kind);
  });
});

describe("failure detection", () => {
  it("recognises SSH and HTTPS authentication failures", () => {
    expect(isSshFailure("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.")).toBe(true);
    expect(isSshFailure("Host key verification failed.")).toBe(true);
    expect(isSshFailure("! [rejected] main -> main (fetch first)")).toBe(false);
    expect(isHttpsAuthFailure("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe(true);
    expect(isHttpsAuthFailure("remote: Invalid username or token.")).toBe(true);
  });
});

describe("githubAuthEnv", () => {
  it("passes the token as a header through the environment", () => {
    const env = githubAuthEnv("tok");
    expect(env).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from("x-access-token:tok").toString("base64")}`,
    });
  });

  it("can rewrite SSH URLs to HTTPS for one command", () => {
    const env = githubAuthEnv("tok", { viaHttps: true });
    expect(env.GIT_CONFIG_COUNT).toBe("5");
    expect([env.GIT_CONFIG_VALUE_1, env.GIT_CONFIG_VALUE_2]).toEqual(["git@github.com:", "ssh://git@github.com/"]);
  });
});

/** A fake git: `remote get-url` answers `url`; network commands answer from `responses` in order. */
class FakeGit implements GitRunner {
  calls: { args: readonly string[]; env?: Record<string, string> }[] = [];
  constructor(
    private readonly url: string,
    private readonly responses: GitResult[],
  ) {}
  async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
    if (args[0] === "remote") return { stdout: `${this.url}\n`, stderr: "", exitCode: 0 };
    this.calls.push({ args, ...(options.env ? { env: options.env } : {}) });
    const result = this.responses.shift() ?? { stdout: "", stderr: "", exitCode: 0 };
    if (result.exitCode !== 0 && !options.allowFailure) throw new GitCommandError(args, result);
    return result;
  }
}

const ok: GitResult = { stdout: "", stderr: "", exitCode: 0 };
const sshDenied: GitResult = {
  stdout: "",
  stderr: "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
  exitCode: 128,
};

describe("SignedInGitRunner", () => {
  it("adds the token to HTTPS network commands only", async () => {
    const git = new FakeGit("https://github.com/o/r.git", []);
    const runner = new SignedInGitRunner(git, async () => "tok");

    await runner.run(["fetch", "origin"]);
    await runner.run(["status"]);

    expect(git.calls[0]!.env?.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(git.calls[1]!.env).toBeUndefined();
  });

  it("uses the user's SSH setup when it works", async () => {
    const git = new FakeGit("git@github.com:o/r.git", [ok]);
    const runner = new SignedInGitRunner(git, async () => "tok");

    await runner.run(["push", "origin", "HEAD"]);

    expect(git.calls).toHaveLength(1);
    expect(git.calls[0]!.env).toBeUndefined();
  });

  it("retries over HTTPS with the token when SSH is refused", async () => {
    const git = new FakeGit("git@github.com:o/r.git", [sshDenied, ok]);
    const runner = new SignedInGitRunner(git, async () => "tok");

    expect((await runner.run(["fetch", "origin"])).exitCode).toBe(0);
    expect(git.calls).toHaveLength(2);
    expect(git.calls[1]!.env?.GIT_CONFIG_VALUE_1).toBe("git@github.com:");
  });

  it("doesn't retry failures that aren't about SSH", async () => {
    const rejected = { stdout: "", stderr: "! [rejected] (fetch first)", exitCode: 1 };
    const git = new FakeGit("git@github.com:o/r.git", [rejected]);
    const runner = new SignedInGitRunner(git, async () => "tok");

    expect(await runner.run(["push"], { allowFailure: true })).toEqual(rejected);
    expect(git.calls).toHaveLength(1);
  });

  it("reports the SSH failure when there's no token, keeping the caller's error handling", async () => {
    const git = new FakeGit("git@github.com:o/r.git", [sshDenied]);
    const runner = new SignedInGitRunner(git, async () => undefined);

    await expect(runner.run(["fetch", "origin"])).rejects.toBeInstanceOf(GitCommandError);
    expect(git.calls).toHaveLength(1);
  });

  it("leaves other hosts alone", async () => {
    const git = new FakeGit("/tmp/remote.git", [ok]);
    await new SignedInGitRunner(git, async () => "tok").run(["fetch"]);
    expect(git.calls[0]!.env).toBeUndefined();
  });

  it("tells a network failure apart from a refused SSH key, and only retries the latter", async () => {
    const offline = {
      stdout: "",
      stderr: "ssh: Could not resolve hostname github.com: Temporary failure in name resolution\nfatal: Could not read from remote repository.",
      exitCode: 128,
    };
    expect(isNetworkFailure(offline.stderr)).toBe(true);
    expect(isSshFailure(offline.stderr)).toBe(false);

    const git = new FakeGit("git@github.com:o/r.git", [offline]);
    const result = await new SignedInGitRunner(git, async () => "tok").run(["fetch"], { allowFailure: true });
    expect(result.exitCode).toBe(128);
    expect(git.calls).toHaveLength(1);
  });

  it("gives network commands a time limit", async () => {
    const seen: GitRunOptions[] = [];
    const git: GitRunner = {
      run: async (args, options = {}) => {
        if (args[0] !== "remote") seen.push(options);
        return { stdout: args[0] === "remote" ? "/tmp/x.git\n" : "", stderr: "", exitCode: 0 };
      },
    };
    await new SignedInGitRunner(git, async () => undefined).run(["fetch"]);
    expect(seen[0]!.timeoutMs).toBeGreaterThan(0);
  });
});
