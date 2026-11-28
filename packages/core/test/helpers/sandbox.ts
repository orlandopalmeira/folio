import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeGitRunner } from "../../src/node/index.js";

/**
 * A throwaway "GitHub": a bare remote plus helpers to create clones of it.
 * Every test gets its own sandbox, removed afterwards.
 */
export class Sandbox {
  private constructor(readonly root: string) {}

  static async create(): Promise<Sandbox> {
    const root = await mkdtemp(join(tmpdir(), "folio-test-"));
    const sandbox = new Sandbox(root);
    await sandbox.git(root, "init", "--bare", "--initial-branch=main", "remote.git");

    // Seed the remote with a first commit on main.
    const seed = await sandbox.clone("seed");
    await writeFile(join(seed, "fees.csv"), "currency,fee\nEUR,1.5\n");
    await sandbox.git(seed, "add", ".");
    await sandbox.git(seed, "commit", "-m", "Initial data");
    await sandbox.git(seed, "push", "origin", "main");
    return sandbox;
  }

  get remote(): string {
    return join(this.root, "remote.git");
  }

  async clone(name: string): Promise<string> {
    await this.git(this.root, "clone", this.remote, name);
    const dir = join(this.root, name);
    await this.git(dir, "config", "user.name", "Test User");
    await this.git(dir, "config", "user.email", "test@example.com");
    await this.git(dir, "config", "commit.gpgsign", "false");
    return dir;
  }

  async git(cwd: string, ...args: string[]): Promise<string> {
    const result = await new NodeGitRunner(cwd).run(args);
    return result.stdout;
  }

  async dispose(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}
