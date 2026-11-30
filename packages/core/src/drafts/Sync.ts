import type { GitRunner } from "../git/GitRunner.js";
import { Repository } from "../git/Repository.js";
import { SafetyPoints, type SafetyPoint } from "../safety/SafetyPoints.js";
import { Combine, wouldOverwriteMessage, type CombinePlan } from "./Combine.js";

export interface SyncStatus {
  /** The published branch this draft is compared to, e.g. "main". */
  published: string;
  /** Published versions this draft doesn't have yet. */
  behind: number;
  /** Versions in this draft that aren't published yet. */
  ahead: number;
}

export type SyncResult =
  | { kind: "up-to-date" }
  | { kind: "synced"; safetyPoint: SafetyPoint | null }
  /**
   * Git found clashing lines. Nothing was changed: the draft is exactly as
   * before. `plan` says what Folio can combine by itself and which choices
   * are left to the user; pass it to `Combine.finish` with the answers.
   */
  | { kind: "conflict"; files: string[]; safetyPoint: SafetyPoint; plan: CombinePlan };

export type SyncErrorCode =
  | "offline"
  | "no-published-version"
  | "no-draft"
  | "unsaved-changes"
  | "operation-in-progress"
  | "would-overwrite";

export class SyncError extends Error {
  constructor(
    readonly code: SyncErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SyncError";
  }
}

/**
 * Keeps a draft up to date with the published version, by rebasing it.
 * A sync either finishes completely or changes nothing: git is never left in
 * the middle of a rebase.
 */
export class Sync {
  private readonly repo: Repository;

  constructor(
    private readonly git: GitRunner,
    private readonly safety: SafetyPoints = new SafetyPoints(git),
    private readonly remote = "origin",
  ) {
    this.repo = new Repository(git);
  }

  /** Downloads what others published. Returns false when offline. */
  async fetch(): Promise<boolean> {
    const result = await this.git.run(["fetch", "--quiet", "--prune", this.remote], {
      allowFailure: true,
    });
    return result.exitCode === 0;
  }

  /** How the current branch compares to the published version, as last fetched. */
  async status(): Promise<SyncStatus | null> {
    const published = await this.repo.defaultBranch(this.remote);
    if (!published) return null;
    const result = await this.git.run(
      ["rev-list", "--left-right", "--count", `HEAD...${this.remote}/${published}`],
      { allowFailure: true },
    );
    if (result.exitCode !== 0) return null;
    const [ahead = 0, behind = 0] = result.stdout.trim().split(/\s+/).map(Number);
    return { published, ahead, behind };
  }

  async sync(): Promise<SyncResult> {
    if (await this.repo.isOperationInProgress()) {
      throw new SyncError("operation-in-progress", "Finish or undo the interrupted update first.");
    }
    const branch = await this.repo.currentBranch();
    if (branch === null) throw new SyncError("no-draft", "Open a draft before syncing.");

    if (!(await this.fetch())) {
      throw new SyncError("offline", "Couldn't reach GitHub. Check your connection and try again.");
    }
    const status = await this.status();
    if (!status) {
      throw new SyncError("no-published-version", "Couldn't find the published version on GitHub.");
    }
    if (status.behind === 0) return { kind: "up-to-date" };

    const upstream = `${this.remote}/${status.published}`;
    if (branch === status.published) {
      if (status.ahead > 0) {
        throw new SyncError(
          "unsaved-changes",
          "Your copy of the published version has versions that were never published. Create a draft with them first.",
        );
      }
      const replaced = await this.repo.ignoredFilesReplacedBy(upstream);
      if (replaced.length > 0) throw new SyncError("would-overwrite", wouldOverwriteMessage(replaced));
      return this.fastForward(upstream);
    }

    if ((await this.repo.changedFiles()).length > 0) {
      throw new SyncError("unsaved-changes", "Save your changes as a version first, then sync.");
    }

    const overwritten = await this.repo.ignoredFilesReplacedBy(upstream);
    if (overwritten.length > 0) throw new SyncError("would-overwrite", wouldOverwriteMessage(overwritten));

    const safetyPoint = await this.safety.create("before-sync");
    const rebase = await this.git.run(["rebase", "--no-autostash", upstream], {
      allowFailure: true,
      env: { GIT_SEQUENCE_EDITOR: "true" },
    });
    if (rebase.exitCode === 0) return { kind: "synced", safetyPoint };

    // Note what clashed, then put everything back as it was.
    const conflicted = await this.git.run(["diff", "--name-only", "-z", "--diff-filter=U"], {
      allowFailure: true,
    });
    await this.git.run(["rebase", "--abort"], { allowFailure: true });
    if (await this.repo.isOperationInProgress()) {
      // Should never happen; the safety point still holds the user's work.
      await this.safety.restore(safetyPoint).catch(() => undefined);
    }
    const files = conflicted.stdout.split("\0").filter((file) => file.length > 0);
    const plan = await new Combine(this.git, this.safety).plan(upstream, status.published);
    return { kind: "conflict", files, safetyPoint, plan };
  }

  /**
   * On the published version itself there's nothing to rebase: just move
   * forward. Unsaved edits are kept; git refuses if they'd be overwritten.
   */
  private async fastForward(upstream: string): Promise<SyncResult> {
    const result = await this.git.run(["merge", "--ff-only", "--quiet", upstream], {
      allowFailure: true,
    });
    if (result.exitCode === 0) return { kind: "synced", safetyPoint: null };
    throw new SyncError(
      "unsaved-changes",
      "Some files you changed were also updated by others. Create a draft with your changes first.",
    );
  }
}
