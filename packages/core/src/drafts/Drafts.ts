import { GitCommandError, type GitRunner } from "../git/GitRunner.js";
import { Repository, fetchRemote } from "../git/Repository.js";
import { buildBranchName, slugify, validateBranchName } from "./branchName.js";

export type DraftErrorCode =
  | "empty-title"
  | "invalid-name"
  | "draft-exists"
  | "operation-in-progress"
  | "empty-message"
  | "nothing-to-save"
  | "on-published-version"
  | "no-draft"
  | "unsaved-changes";

export class DraftError extends Error {
  constructor(
    readonly code: DraftErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DraftError";
  }
}

export interface CreateDraftOptions {
  /** Prefix required by the team's naming convention, e.g. "feature/". */
  prefix?: string;
  remote?: string;
}

export interface CreatedDraft {
  branch: string;
  /**
   * True when the draft starts from the latest published version on GitHub.
   * False when it had to start from the local copy (offline, or unsaved
   * changes that clash with newer published ones); syncing catches it up later.
   */
  fromLatest: boolean;
}

/**
 * Drafts are git branches; versions are commits. This class is the only place
 * that turns those user-facing actions into git commands.
 */
export class Drafts {
  private readonly repo: Repository;

  constructor(private readonly git: GitRunner) {
    this.repo = new Repository(git);
  }

  /**
   * Creates a draft from a human title and switches to it. Unsaved changes
   * come along with the user, so starting to edit before creating a draft
   * never loses work.
   */
  async create(title: string, options: CreateDraftOptions = {}): Promise<CreatedDraft> {
    const { prefix = "", remote = "origin" } = options;
    if (slugify(title).length === 0) {
      throw new DraftError("empty-title", "Give the draft a name with at least one letter or number.");
    }
    let branch = buildBranchName(title, prefix);
    if (validateBranchName(branch) !== null) {
      throw new DraftError("invalid-name", `"${branch}" can't be used as a draft name.`);
    }
    if (await this.repo.isOperationInProgress()) {
      throw new DraftError("operation-in-progress", "Finish or undo the interrupted update first.");
    }

    // Best effort: offline or without credentials we still create the draft.
    const fetched = await fetchRemote(this.git, remote);

    // A name already used (often last month's draft, merged long ago) gets a
    // number instead of a dead end: "december-fees-2".
    const taken = async (name: string) =>
      (await this.refExists(`refs/heads/${name}`)) || (await this.refExists(`refs/remotes/${remote}/${name}`));
    let candidate = branch;
    for (let n = 2; await taken(candidate); n++) {
      if (n > 99) throw new DraftError("draft-exists", `A draft called "${branch}" already exists.`);
      candidate = `${branch}-${n}`;
    }
    branch = candidate;

    // Start from the latest published version when possible. `git switch`
    // refuses (and changes nothing) if unsaved changes would be overwritten.
    const published = await this.repo.defaultBranch(remote);
    if (published && (await this.refExists(`refs/remotes/${remote}/${published}`))) {
      const result = await this.git.run(
        ["switch", "--no-track", "-c", branch, `${remote}/${published}`],
        { allowFailure: true },
      );
      if (result.exitCode === 0) return { branch, fromLatest: fetched.exitCode === 0 };
      // Starting from here instead is only right on the published version:
      // from another draft, the new one would carry that draft's versions.
      const current = await this.repo.currentBranch();
      if (current !== null && current !== published) {
        throw new DraftError(
          "unsaved-changes",
          "Your unsaved changes are in files this draft already changed. Save them as a version of this draft first, then create the new one.",
        );
      }
    }

    await this.git.run(["switch", "-c", branch]);
    return { branch, fromLatest: false };
  }

  /**
   * Saves every change in the working tree (including new and deleted files)
   * as a new version of the current draft. The message is always the user's.
   */
  async saveVersion(message: string): Promise<{ commit: string }> {
    const text = message.trim();
    if (text.length === 0) {
      throw new DraftError("empty-message", "Describe what changed in this version.");
    }

    const branch = await this.repo.currentBranch();
    if (branch === null) {
      throw new DraftError("no-draft", "Open a draft before saving a version.");
    }
    if (branch === (await this.repo.defaultBranch())) {
      throw new DraftError(
        "on-published-version",
        "The published version can't be changed directly. Create a draft first.",
      );
    }
    if (await this.repo.isOperationInProgress()) {
      throw new DraftError("operation-in-progress", "Finish or undo the interrupted update first.");
    }
    if ((await this.repo.changedFiles()).length === 0) {
      throw new DraftError("nothing-to-save", "There are no changes to save.");
    }

    // Lock files, system clutter and likely secrets stay out of the version.
    // (Decided before staging: once staged they're no longer "new files".)
    const skipped = (await this.repo.status()).skippedFiles;
    await this.git.run(["add", "--all"]);
    if (skipped.length > 0) {
      await this.git.run(["--literal-pathspecs", "reset", "--quiet", "--", ...skipped]);
    }
    // Message through stdin, kept as typed: "whitespace" cleanup keeps lines
    // starting with "#" (e.g. "#12 December fees"), which "strip" would delete.
    const commit = await this.git.run(["commit", "--quiet", "--cleanup=whitespace", "--file=-"], {
      input: `${text}\n`,
      allowFailure: true,
    });
    if (commit.exitCode !== 0) {
      // A hook, a signing key or a missing name stopped it: leave nothing staged
      // behind, so the folder is exactly as before the click.
      await this.git.run(["reset", "--quiet"], { allowFailure: true });
      throw new GitCommandError(["commit"], commit);
    }
    const head = await this.git.run(["rev-parse", "HEAD"]);
    return { commit: head.stdout.trim() };
  }

  private async refExists(ref: string): Promise<boolean> {
    const result = await this.git.run(["rev-parse", "--quiet", "--verify", ref], {
      allowFailure: true,
    });
    return result.exitCode === 0;
  }
}
