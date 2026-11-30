import type { GitResult, GitRunner } from "./GitRunner.js";

export interface RepositoryStatus {
  /** Current branch name, or null when HEAD is detached. */
  branch: string | null;
  /** Files with changes that have not been saved as a version yet. */
  changedFiles: string[];
  /** Those of `changedFiles` that were deleted. */
  deletedFiles: string[];
  /**
   * New files Folio leaves out of versions: lock and system files (`~$x.xlsx`,
   * `.DS_Store`…) and files that look like secrets (`.env`, keys).
   */
  skippedFiles: string[];
  /** True while git is in the middle of a rebase or merge. */
  operationInProgress: boolean;
}

export interface FileChange {
  path: string;
  /** Not known to git yet (a new file). */
  untracked: boolean;
  deleted: boolean;
}

/** Office/LibreOffice lock files and operating system clutter: never data. */
const JUNK_FILE = /(^|\/)(~\$[^/]*|\.~lock\.[^/]*#|\.DS_Store|Thumbs\.db|desktop\.ini)$/i;
/** Files that usually hold passwords or keys: never published by accident. */
const SECRET_FILE = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519)[^/]*)$/i;

/** Whether Folio keeps a new (untracked) file out of versions. */
export function isSkippedFile(path: string): boolean {
  return JUNK_FILE.test(path) || SECRET_FILE.test(path);
}

/**
 * Read-only and low-level operations on a single local clone.
 * Higher-level workflows (drafts, sync, publish) are built on top of this.
 */
export class Repository {
  constructor(private readonly git: GitRunner) {}

  async status(): Promise<RepositoryStatus> {
    const [branch, changes, operationInProgress] = await Promise.all([
      this.currentBranch(),
      this.changes(),
      this.isOperationInProgress(),
    ]);
    const kept = changes.filter((c) => !(c.untracked && isSkippedFile(c.path)));
    return {
      branch,
      changedFiles: kept.map((c) => c.path),
      deletedFiles: kept.filter((c) => c.deleted).map((c) => c.path),
      skippedFiles: changes.filter((c) => c.untracked && isSkippedFile(c.path)).map((c) => c.path),
      operationInProgress,
    };
  }

  async currentBranch(): Promise<string | null> {
    const result = await this.git.run(["symbolic-ref", "--quiet", "--short", "HEAD"], {
      allowFailure: true,
    });
    return result.exitCode === 0 ? result.stdout.trim() : null;
  }

  /** Files changed since the last version, minus the ones Folio leaves out (see `isSkippedFile`). */
  async changedFiles(): Promise<string[]> {
    return (await this.changes()).filter((c) => !(c.untracked && isSkippedFile(c.path))).map((c) => c.path);
  }

  /** Every change in the working tree, as `git status` sees it. */
  async changes(): Promise<FileChange[]> {
    const result = await this.git.run(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    return parsePorcelainEntries(result.stdout);
  }

  async isOperationInProgress(): Promise<boolean> {
    // Git deletes these when the operation ends, so their presence is reliable.
    for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const result = await this.git.run(["rev-parse", "--quiet", "--verify", ref], {
        allowFailure: true,
      });
      if (result.exitCode === 0) return true;
    }
    return this.isRebaseInProgress();
  }

  /**
   * REBASE_HEAD is NOT a reliable signal: git leaves it behind after a rebase
   * that stopped on a conflict is continued to the end. So, like `git status`,
   * we rely on the rebase state directories, which git reports in its status
   * header. Requires the runner to use the C locale (see GitRunner).
   */
  private async isRebaseInProgress(): Promise<boolean> {
    const result = await this.git.run([
      "--no-optional-locks",
      "status",
      "--no-ahead-behind",
      "--untracked-files=no",
    ]);
    return /rebase in progress|You are currently rebasing|in the middle of an am session/.test(
      result.stdout,
    );
  }

  /**
   * Files that moving to `target` would create, but that already exist on disk
   * untracked: hidden by .gitignore (git replaces those silently, as
   * expendable, and safety points don't include them) or left out by Folio
   * (`.DS_Store`, `.env`…: git refuses and the whole update fails). Either way
   * Folio checks first and names them.
   */
  async untrackedFilesReplacedBy(target: string): Promise<string[]> {
    const added = await this.git.run(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", "HEAD", target]);
    const paths = added.stdout.split("\0").filter((p) => p.length > 0);
    if (paths.length === 0) return [];
    // Without --exclude-standard: every untracked file, ignored or not.
    const untracked = await this.git.run(["--literal-pathspecs", "ls-files", "-z", "--others", "--", ...paths]);
    return untracked.stdout.split("\0").filter((p) => p.length > 0);
  }

  /**
   * The remote's default branch (e.g. "main"), as known locally. Falls back to
   * `main`/`master` when `origin/HEAD` is missing or points to a branch that no
   * longer exists, so the published version is never mistaken for a draft.
   */
  async defaultBranch(remote = "origin"): Promise<string | null> {
    const result = await this.git.run(
      ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`],
      { allowFailure: true },
    );
    const ref = result.exitCode === 0 ? result.stdout.trim() : "";
    const named = ref.startsWith(`${remote}/`) ? ref.slice(remote.length + 1) : ref;
    for (const candidate of [named, "main", "master"]) {
      if (candidate && (await this.refExists(`refs/remotes/${remote}/${candidate}`))) return candidate;
    }
    return null;
  }

  /**
   * Cancels a rebase, merge, cherry-pick or revert left half-done (by another
   * tool, or a crash), putting the branch and files back as they were before
   * it started. Returns false when there was nothing to cancel.
   */
  async abortOperation(): Promise<boolean> {
    if (await this.isRebaseInProgress()) {
      const rebase = await this.git.run(["rebase", "--abort"], { allowFailure: true });
      if (rebase.exitCode === 0) return true;
      await this.git.run(["am", "--abort"]);
      return true;
    }
    for (const [ref, command] of [
      ["MERGE_HEAD", "merge"],
      ["CHERRY_PICK_HEAD", "cherry-pick"],
      ["REVERT_HEAD", "revert"],
    ] as const) {
      if (await this.refExists(ref)) {
        await this.git.run([command, "--abort"]);
        return true;
      }
    }
    return false;
  }

  /** Installed git version as [major, minor, patch]. */
  async gitVersion(): Promise<[number, number, number]> {
    const out = (await this.git.run(["--version"])).stdout;
    const [major = 0, minor = 0, patch = 0] = (/(\d+)\.(\d+)(?:\.(\d+))?/.exec(out) ?? [])
      .slice(1)
      .map((n) => Number(n ?? 0));
    return [major, minor, patch];
  }

  private async refExists(ref: string): Promise<boolean> {
    const result = await this.git.run(["rev-parse", "--quiet", "--verify", ref], { allowFailure: true });
    return result.exitCode === 0;
  }
}

/** The oldest git Folio works with (`merge-tree --write-tree`). */
export const MINIMUM_GIT_VERSION: readonly [number, number] = [2, 38];

/** Parses `git status --porcelain=v1 -z` into changes. */
export function parsePorcelainEntries(output: string): FileChange[] {
  const entries = output.split("\0").filter((entry) => entry.length > 0);
  const changes: FileChange[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const status = entry.slice(0, 2);
    changes.push({ path: entry.slice(3), untracked: status === "??", deleted: status.includes("D") });
    // Renames and copies are followed by the original path, which we skip.
    if (status.includes("R") || status.includes("C")) i++;
  }
  return changes;
}

/** Parses `git status --porcelain=v1 -z` into a list of paths. */
export function parsePorcelainZ(output: string): string[] {
  const entries = output.split("\0").filter((entry) => entry.length > 0);
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const status = entry.slice(0, 2);
    files.push(entry.slice(3));
    // Renames and copies are followed by the original path, which we skip.
    if (status.includes("R") || status.includes("C")) i++;
  }
  return files;
}

/**
 * Fetches `remote`, then makes sure the remote's default branch is known
 * locally. Clones record it as `origin/HEAD`, but a folder set up by hand
 * (init + remote add) has none, and a default branch other than main/master
 * was then taken for a draft: versions were saved straight onto it.
 */
export async function fetchRemote(git: GitRunner, remote = "origin"): Promise<GitResult> {
  const fetched = await git.run(["fetch", "--quiet", "--prune", remote], { allowFailure: true });
  if (fetched.exitCode !== 0) return fetched;
  const known = await git.run(["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`], { allowFailure: true });
  if (known.exitCode === 0) return fetched;
  const head = await git.run(["ls-remote", "--symref", remote, "HEAD"], { allowFailure: true });
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head.stdout)?.[1];
  if (branch) {
    await git.run(["symbolic-ref", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/${branch}`], {
      allowFailure: true,
    });
  }
  return fetched;
}
