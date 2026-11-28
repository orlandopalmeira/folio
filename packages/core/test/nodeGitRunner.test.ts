import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { GitCommandError } from "../src/index.js";
import { NodeGitRunner } from "../src/node/index.js";

describe("NodeGitRunner", () => {
  const git = new NodeGitRunner(tmpdir());

  it("runs a command without stdin input", async () => {
    const result = await git.run(["--version"]);
    expect(result.stdout).toMatch(/^git version/);
  });

  it("does not fail when git exits before reading its input", async () => {
    // Far bigger than a pipe buffer: git exits long before consuming it.
    const input = "x".repeat(4 * 1024 * 1024);
    for (let i = 0; i < 5; i++) {
      const result = await git.run(["--version"], { input });
      expect(result.exitCode).toBe(0);
    }
  });

  it("rejects with GitCommandError on failure", async () => {
    await expect(git.run(["not-a-command"])).rejects.toBeInstanceOf(GitCommandError);
  });

  it("returns the failure when allowFailure is set", async () => {
    const result = await git.run(["not-a-command"], { allowFailure: true });
    expect(result.exitCode).not.toBe(0);
  });
});
