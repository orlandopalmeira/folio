import type { GitRunner } from "../git/GitRunner.js";
import { Repository } from "../git/Repository.js";
import { isHttpsAuthFailure, isNetworkFailure, isSshFailure } from "../github/auth.js";
import { SafetyPoints } from "../safety/SafetyPoints.js";

export interface DraftInfo {
  branch: string;
  published: string;
  /** Versions in the draft that aren't in the published version. */
  versions: number;
  /** Versions not on GitHub yet (all of them if the draft was never sent). */
  unsent: number;
  /** Whether the draft exists on GitHub. */
  sent: boolean;
}

export type PublishErrorCode =
  | "on-published-version"
  | "no-draft"
  | "no-versions"
  | "unsaved-changes"
  | "auth"
  | "no-access"
  | "offline"
  | "changed-on-github"
  | "rejected";

export class PublishError extends Error {
  constructor(
    readonly code: PublishErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PublishError";
  }
}

/**
 * Sends a draft to GitHub and prepares its pull request text. Never invents
 * words: titles and descriptions come from the user's own version messages.
 */
export class Publish {
  private readonly repo: Repository;

  constructor(
    private readonly git: GitRunner,
    private readonly safety: SafetyPoints = new SafetyPoints(git),
    private readonly remote = "origin",
  ) {
    this.repo = new Repository(git);
  }

  async info(): Promise<DraftInfo | null> {
    const branch = await this.repo.currentBranch();
    const published = await this.repo.defaultBranch(this.remote);
    if (!branch || !published || branch === published) return null;
    if (!(await this.exists(`refs/remotes/${this.remote}/${published}`))) return null;

    const versions = await this.count(`${this.remote}/${published}..HEAD`);
    const sent = await this.exists(`refs/remotes/${this.remote}/${branch}`);
    const unsent = sent ? await this.count(`${this.remote}/${branch}..HEAD`) : versions;
    return { branch, published, versions, unsent, sent };
  }

  /** The draft's version messages, oldest first. */
  async messages(): Promise<string[]> {
    const info = await this.requireDraft();
    const log = await this.git.run([
      "log",
      "--reverse",
      "--format=%B%x00",
      `${this.remote}/${info.published}..HEAD`,
    ]);
    return log.stdout
      .split("\0")
      .map((m) => m.trim())
      .filter((m) => m.length > 0);
  }

  /** A title and description for the pull request, from the user's messages. */
  async suggestedText(): Promise<{ title: string; body: string }> {
    const messages = await this.messages();
    const [first = ""] = messages;
    const [line = "", ...rest] = first.split("\n");
    const { title, cut } = shortTitle(line.trim());
    if (messages.length <= 1) {
      // A long first line keeps all its words: in full in the description.
      const body = [cut ? line.trim() : "", rest.join("\n").trim()].filter(Boolean).join("\n\n");
      return { title, body };
    }
    return { title, body: messages.map((m) => `- ${m.replace(/\n/g, "\n  ")}`).join("\n") };
  }

  /**
   * Turns the draft's versions into one, keeping all their messages, so the
   * pull request isn't a pile of small steps. A safety point comes first.
   */
  async combineVersions(): Promise<void> {
    const info = await this.requireDraft();
    if (info.versions < 2) return;
    if ((await this.repo.changedFiles()).length > 0) {
      throw new PublishError("unsaved-changes", "Save your changes as a version first.");
    }
    const messages = await this.messages();
    const base = (await this.git.run(["merge-base", "HEAD", `${this.remote}/${info.published}`])).stdout.trim();
    const commit = (
      await this.git.run(["commit-tree", "HEAD^{tree}", "-p", base, "-F", "-"], {
        input: `${messages.join("\n\n")}\n`,
      })
    ).stdout.trim();
    await this.safety.create("before-squash");
    await this.git.run(["reset", "--quiet", "--keep", commit]);
  }

  /**
   * Combines the draft's versions into one and sends it. If sending fails,
   * the versions are put back as they were: a failed send changes nothing.
   */
  async combineAndSend(env?: Record<string, string>): Promise<void> {
    const before = (await this.git.run(["rev-parse", "HEAD"])).stdout.trim();
    await this.combineVersions();
    try {
      await this.send(env);
    } catch (error) {
      // Same files either way: only the versions go back to how they were.
      await this.git.run(["reset", "--quiet", "--keep", before], { allowFailure: true });
      throw error;
    }
  }

  /**
   * Sends the draft's versions to GitHub. After a sync or a combine, the
   * versions on GitHub are replaced, but only if nobody else changed them
   * there in the meantime.
   *
   * `env` lets the caller supply credentials (e.g. an HTTP auth header).
   */
  async send(env?: Record<string, string>): Promise<void> {
    const info = await this.requireDraft();
    if (info.versions === 0) {
      throw new PublishError("no-versions", "Save a version before sending the draft.");
    }
    const result = await this.git.run(
      [
        "push",
        "--porcelain",
        "--force-with-lease",
        "--force-if-includes",
        "--set-upstream",
        this.remote,
        `HEAD:refs/heads/${info.branch}`,
      ],
      { allowFailure: true, ...(env ? { env } : {}) },
    );
    if (result.exitCode === 0) return;

    const output = `${result.stdout}\n${result.stderr}`;
    if (/stale info|fetch first|non-fast-forward|remote ref updated since checkout/i.test(output)) {
      throw new PublishError(
        "changed-on-github",
        "Someone else changed this draft on GitHub. Get the latest changes first.",
      );
    }
    // Only git's own messages (stderr): stdout names the draft, and a draft
    // called "Fix invoice 4030" once read as an HTTP 403.
    const { stderr } = result;
    if (isNetworkFailure(stderr)) {
      throw new PublishError("offline", "Couldn't reach GitHub, so nothing was sent. Check your connection and try again.");
    }
    if (/returned error: 403|Permission to \S+ denied|Repository not found|not found\s*$/im.test(stderr)) {
      throw new PublishError(
        "no-access",
        "Your GitHub account can't send drafts to this repository. Ask its owners for write access.",
      );
    }
    if (isHttpsAuthFailure(stderr) || isSshFailure(stderr)) {
      throw new PublishError("auth", "GitHub didn't accept your credentials. Sign in to GitHub and try again.");
    }
    throw new PublishError("rejected", `GitHub refused the draft: ${stderr.trim()}`);
  }

  private async requireDraft(): Promise<DraftInfo> {
    const branch = await this.repo.currentBranch();
    if (!branch) throw new PublishError("no-draft", "Open a draft first.");
    const info = await this.info();
    if (!info) {
      throw new PublishError("on-published-version", "Open a draft first: the published version can't be sent.");
    }
    return info;
  }

  private async count(range: string): Promise<number> {
    return Number((await this.git.run(["rev-list", "--count", range])).stdout.trim());
  }

  private async exists(ref: string): Promise<boolean> {
    const result = await this.git.run(["rev-parse", "--quiet", "--verify", ref], { allowFailure: true });
    return result.exitCode === 0;
  }
}

/** GitHub rejects pull request titles longer than this. */
export const MAX_TITLE_LENGTH = 256;
/** Suggested titles are kept shorter, to read well in lists. */
const SUGGESTED_TITLE_LENGTH = 100;

/** The first line of a message as a title, cut at a word if it's too long. */
function shortTitle(line: string): { title: string; cut: boolean } {
  if (line.length <= SUGGESTED_TITLE_LENGTH) return { title: line, cut: false };
  const slice = line.slice(0, SUGGESTED_TITLE_LENGTH);
  const space = slice.lastIndexOf(" ");
  return { title: `${(space > 40 ? slice.slice(0, space) : slice).trimEnd()}…`, cut: true };
}
