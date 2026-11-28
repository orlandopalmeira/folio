import type { GitRunner } from "../git/GitRunner.js";
import { Repository } from "../git/Repository.js";

/**
 * Why a safety point was taken. Shown to the user in the version history
 * ("Before syncing, 2 hours ago"), so every risky operation gets its own reason.
 */
export type SafetyPointReason =
  | "before-sync"
  | "before-squash"
  | "before-restore"
  | "before-discard"
  | "before-switch-draft"
  | "manual";

export interface SafetyPoint {
  /** Stable identifier, also the last segment of the ref. */
  id: string;
  /** Full ref name, e.g. refs/folio/safety-points/1764331200000-ab12. */
  ref: string;
  /** Commit holding the full working tree, including unsaved and new files. */
  commit: string;
  /** The tree of that commit, used to skip duplicate safety points. */
  tree: string;
  reason: SafetyPointReason;
  /** Branch that was checked out, or null when HEAD was detached. */
  branch: string | null;
  /** Commit HEAD pointed to, or null in a repository without commits. */
  head: string | null;
  createdAt: Date;
}

export interface SafetyPointsOptions {
  /** Maximum safety points kept per branch; the oldest are removed first. */
  maxPerBranch?: number;
  /** Injectable clock, for tests. */
  now?: () => Date;
}

export type SafetyPointErrorCode = "operation-in-progress" | "different-branch";

export class SafetyPointError extends Error {
  constructor(
    readonly code: SafetyPointErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SafetyPointError";
  }
}

export const SAFETY_POINTS_NAMESPACE = "refs/folio/safety-points";

/** Identity used for safety point commits. They never leave the user's machine. */
const FOLIO_IDENTITY = {
  GIT_AUTHOR_NAME: "Folio",
  GIT_AUTHOR_EMAIL: "folio@localhost",
  GIT_COMMITTER_NAME: "Folio",
  GIT_COMMITTER_EMAIL: "folio@localhost",
};

/** Temporary index inside the git directory, so the user's index is never touched. */
const SNAPSHOT_INDEX = "folio-snapshot-index";

/**
 * Automatic, invisible backups of the user's work.
 *
 * A safety point is a commit of the *entire* working tree (saved versions,
 * unsaved edits and new files, respecting .gitignore) stored under a private
 * ref namespace. Taking one never changes the user's files, index or branch.
 * These refs are not pushed by default, and deleting them lets git's normal
 * garbage collection reclaim the space.
 */
export class SafetyPoints {
  private readonly repo: Repository;
  private readonly maxPerBranch: number;
  private readonly now: () => Date;

  constructor(
    private readonly git: GitRunner,
    options: SafetyPointsOptions = {},
  ) {
    this.repo = new Repository(git);
    this.maxPerBranch = options.maxPerBranch ?? 20;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Runs `operation` after taking a safety point. This is how every risky
   * operation (sync, squash, discard…) is meant to be wrapped.
   */
  async guard<T>(reason: SafetyPointReason, operation: () => Promise<T>): Promise<T> {
    await this.create(reason);
    return operation();
  }

  /**
   * Takes a safety point of the current state. If nothing changed since the
   * latest safety point of this branch, that one is returned instead.
   */
  async create(reason: SafetyPointReason): Promise<SafetyPoint> {
    const [branch, head] = await Promise.all([this.repo.currentBranch(), this.headCommit()]);
    const tree = await this.snapshotTree(head);

    const [latest] = await this.list(branch);
    if (latest && latest.tree === tree && latest.head === head) return latest;

    const createdAt = this.now();
    const message = formatMessage({ reason, branch, head, createdAt });
    const date = createdAt.toISOString();
    const commit = (
      await this.git.run(["commit-tree", tree, ...(head ? ["-p", head] : []), "-F", "-"], {
        input: message,
        env: { ...FOLIO_IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      })
    ).stdout.trim();

    const id = `${createdAt.getTime()}-${commit.slice(0, 8)}`;
    const ref = `${SAFETY_POINTS_NAMESPACE}/${id}`;
    await this.git.run(["update-ref", ref, commit]);
    await this.prune();

    return { id, ref, commit, tree, reason, branch, head, createdAt };
  }

  /** Safety points, newest first. Pass a branch to only list that branch's. */
  async list(branch?: string | null): Promise<SafetyPoint[]> {
    const result = await this.git.run([
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(tree)%00%(contents)%1e",
      SAFETY_POINTS_NAMESPACE,
    ]);
    const points = result.stdout
      .split("\x1e")
      .map((record) => record.replace(/^\n/, ""))
      .filter((record) => record.length > 0)
      .map(parseRecord)
      .filter((point): point is SafetyPoint => point !== null)
      .filter((point) => branch === undefined || point.branch === branch);
    return points.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /**
   * Puts the branch and every file back exactly as they were in `point`.
   * The current state is saved as a safety point first, so a restore can
   * always be undone. Returns that "before-restore" safety point.
   */
  async restore(point: SafetyPoint): Promise<SafetyPoint> {
    if (await this.repo.isOperationInProgress()) {
      throw new SafetyPointError(
        "operation-in-progress",
        "An update is in progress. Finish or cancel it before restoring.",
      );
    }
    const branch = await this.repo.currentBranch();
    if (branch !== point.branch) {
      throw new SafetyPointError(
        "different-branch",
        `This safety point belongs to ${point.branch ?? "a detached HEAD"}, not ${branch ?? "a detached HEAD"}.`,
      );
    }

    const undo = await this.create("before-restore");

    // Make index and working tree match the safety point, removing tracked
    // files that did not exist then. Untracked files are kept.
    await this.git.run(["read-tree", "--reset", "-u", `${point.commit}^{tree}`]);
    if (point.head) {
      // Move the branch back and stage nothing: what were unsaved edits at the
      // time of the safety point are unsaved edits again.
      await this.git.run(["reset", "--quiet", "--mixed", point.head]);
    } else {
      await this.git.run(["read-tree", "--empty"]);
    }
    return undo;
  }

  /** Removes the given safety points. */
  async remove(points: readonly SafetyPoint[]): Promise<void> {
    if (points.length === 0) return;
    const input = points.map((point) => `delete ${point.ref}\n`).join("");
    await this.git.run(["update-ref", "--stdin"], { input });
  }

  /** Removes every safety point Folio has created in this repository. */
  async removeAll(): Promise<void> {
    await this.remove(await this.list());
  }

  /** Keeps only the newest `maxPerBranch` safety points of each branch. */
  async prune(): Promise<void> {
    const perBranch = new Map<string | null, number>();
    const excess: SafetyPoint[] = [];
    for (const point of await this.list()) {
      const count = (perBranch.get(point.branch) ?? 0) + 1;
      perBranch.set(point.branch, count);
      if (count > this.maxPerBranch) excess.push(point);
    }
    await this.remove(excess);
  }

  private async headCommit(): Promise<string | null> {
    const result = await this.git.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      allowFailure: true,
    });
    return result.exitCode === 0 ? result.stdout.trim() : null;
  }

  /** Writes a tree of the whole working tree using a throwaway index. */
  private async snapshotTree(head: string | null): Promise<string> {
    const indexPath = (await this.git.run(["rev-parse", "--git-path", SNAPSHOT_INDEX])).stdout.trim();
    const env = { GIT_INDEX_FILE: indexPath };
    try {
      await this.git.run(head ? ["read-tree", head] : ["read-tree", "--empty"], { env });
      await this.git.run(["add", "--all", "--", ":/"], { env });
      return (await this.git.run(["write-tree"], { env })).stdout.trim();
    } finally {
      // Shrink the temporary index to an empty one so it takes no space.
      await this.git.run(["read-tree", "--empty"], { env, allowFailure: true });
    }
  }
}

interface Metadata {
  reason: SafetyPointReason;
  branch: string | null;
  head: string | null;
  createdAt: Date;
}

function formatMessage({ reason, branch, head, createdAt }: Metadata): string {
  return [
    `Folio safety point: ${reason}`,
    "",
    `folio-reason: ${reason}`,
    `folio-branch: ${branch ?? ""}`,
    `folio-head: ${head ?? ""}`,
    `folio-created-at: ${createdAt.toISOString()}`,
    "",
  ].join("\n");
}

function parseRecord(record: string): SafetyPoint | null {
  const [ref, commit, tree, contents] = record.split("\0");
  if (!ref || !commit || !tree || contents === undefined) return null;

  const fields = new Map<string, string>();
  for (const line of contents.split("\n")) {
    const match = /^folio-([a-z-]+): ?(.*)$/.exec(line);
    if (match) fields.set(match[1]!, match[2]!.trim());
  }
  const reason = fields.get("reason") as SafetyPointReason | undefined;
  const createdAt = new Date(fields.get("created-at") ?? "");
  if (!reason || Number.isNaN(createdAt.getTime())) return null;

  return {
    id: ref.slice(SAFETY_POINTS_NAMESPACE.length + 1),
    ref,
    commit,
    tree,
    reason,
    branch: fields.get("branch") || null,
    head: fields.get("head") || null,
    createdAt,
  };
}
