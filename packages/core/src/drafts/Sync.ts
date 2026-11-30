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
  /**
   * Versions someone else added to this draft on GitHub (a reviewer's
   * suggestion, the same person on another computer) that this copy lacks.
   */
  draftChanged: number;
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
  | "would-overwrite"
  | "busy"
  | "failed";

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
    const branch = await this.repo.currentBranch();
    const draftChanged = branch && branch !== published ? await this.changedOnGitHub(branch) : 0;
    return { published, ahead, behind, draftChanged };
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
    let status = await this.status();
    if (!status) {
      throw new SyncError("no-published-version", "Couldn't find the published version on GitHub.");
    }
    if (status.behind === 0 && status.draftChanged === 0) return { kind: "up-to-date" };

    const upstream = `${this.remote}/${status.published}`;
    if (branch === status.published) {
      if (status.ahead > 0) {
        throw new SyncError(
          "unsaved-changes",
          "Your copy of the published version has versions that were never published. Create a draft with them first.",
        );
      }
      await this.refuseToReplaceIgnored(upstream);
      return this.fastForward(upstream);
    }

    if ((await this.repo.changedFiles()).length > 0) {
      throw new SyncError("unsaved-changes", "Save your changes as a version first, then sync.");
    }

    let safetyPoint: SafetyPoint | null = null;

    // First bring in what others added to this same draft on GitHub, so the
    // pull request can be updated afterwards.
    if (status.draftChanged > 0) {
      const draftUpstream = `${this.remote}/${branch}`;
      await this.refuseToReplaceIgnored(draftUpstream);
      safetyPoint = await this.safety.create("before-sync");
      const outcome = await this.rebaseOnto(draftUpstream, branch, safetyPoint);
      if (outcome) return outcome;
      status = (await this.status()) ?? status;
      if (status.behind === 0) return { kind: "synced", safetyPoint };
    }

    await this.refuseToReplaceIgnored(upstream);
    safetyPoint = await this.safety.create("before-sync");
    return (await this.rebaseOnto(upstream, status.published, safetyPoint)) ?? { kind: "synced", safetyPoint };
  }

  /**
   * Rebases the draft onto `onto`. Returns null when that worked, a conflict
   * plan when versions clash (after putting everything back), and throws when
   * git failed for another reason (a lock, a hook…), also after undoing.
   */
  private async rebaseOnto(onto: string, label: string, safetyPoint: SafetyPoint): Promise<SyncResult | null> {
    const rebase = await this.git.run(["rebase", "--no-autostash", onto], {
      allowFailure: true,
      env: { GIT_SEQUENCE_EDITOR: "true" },
    });
    if (rebase.exitCode === 0) return null;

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
    if (files.length === 0) {
      // Not a clash: git itself couldn't run the update.
      if (/index\.lock|\.lock': File exists|Another git process/i.test(rebase.stderr)) {
        throw new SyncError(
          "busy",
          "Another program is using this folder right now (often VS Code's own Git features). Nothing was changed. Try again in a moment.",
        );
      }
      const detail = rebase.stderr.trim().split("\n").find((line) => line.trim()) ?? "";
      throw new SyncError("failed", `Folio couldn't bring in the latest changes. Nothing was changed. (${detail})`);
    }
    const plan = await new Combine(this.git, this.safety).plan(onto, label);
    return { kind: "conflict", files, safetyPoint, plan };
  }

  /**
   * Versions on GitHub's copy of this draft that this copy never had. Versions
   * this copy replaced itself (after a sync or a combine) are in the branch's
   * own history, so they don't count: only someone else's additions do.
   */
  private async changedOnGitHub(branch: string): Promise<number> {
    const remoteRef = `refs/remotes/${this.remote}/${branch}`;
    const exists = await this.git.run(["rev-parse", "--quiet", "--verify", remoteRef], { allowFailure: true });
    if (exists.exitCode !== 0) return 0;
    const history = await this.git.run(["reflog", "show", "--format=%H", `refs/heads/${branch}`], {
      allowFailure: true,
    });
    const known = history.stdout.split("\n").filter((sha) => /^[0-9a-f]{40,64}$/.test(sha));
    const input = [remoteRef, "^HEAD", ...known.map((sha) => `^${sha}`)].join("\n") + "\n";
    const count = await this.git.run(["rev-list", "--count", "--stdin"], { input, allowFailure: true });
    return count.exitCode === 0 ? Number(count.stdout.trim()) : 0;
  }

  private async refuseToReplaceIgnored(target: string): Promise<void> {
    const replaced = await this.repo.ignoredFilesReplacedBy(target);
    if (replaced.length > 0) throw new SyncError("would-overwrite", wouldOverwriteMessage(replaced));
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
