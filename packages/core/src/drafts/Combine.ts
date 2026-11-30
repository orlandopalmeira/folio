import type { GitRunner } from "../git/GitRunner.js";
import { Repository } from "../git/Repository.js";
import { mergeCsv, type CsvConflict, type Side } from "../merge/csv.js";
import { mergeJson, type JsonConflict } from "../merge/json.js";
import { SafetyPoints } from "../safety/SafetyPoints.js";

/** A whole file both sides changed that Folio can't merge by structure. */
export interface FileConflict {
  id: string;
  kind: "file";
  /** What each side did to the file. */
  mine: "changed" | "deleted";
  theirs: "changed" | "deleted";
}

export type Conflict = (CsvConflict | JsonConflict | FileConflict) & { file: string };

/**
 * Everything needed to bring a draft up to date when git alone can't:
 * Folio's merge by row and cell, plus the questions only the user can answer.
 * Plain data, so it can be sent to a UI and back.
 */
export interface CombinePlan {
  /** Commits the plan was computed for; finishing refuses if either moved. */
  head: string;
  upstream: string;
  published: string;
  /** Who last published a change to the files in conflict, e.g. "Rita". */
  theirName: string;
  /** Versions in the draft; they become a single version when combined. */
  versions: number;
  /** Files git couldn't merge but Folio did, without asking. */
  autoMerged: string[];
  conflicts: Conflict[];
  /**
   * Everything in the draft is already in the published version (typically
   * after its pull request was squash-merged). Finishing just catches up.
   */
  alreadyPublished: boolean;
}

export type CombineErrorCode =
  | "changed-meanwhile"
  | "unanswered"
  | "unsaved-changes"
  | "would-overwrite"
  | "file-and-folder";

export class CombineError extends Error {
  constructor(
    readonly code: CombineErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CombineError";
  }
}

interface Entry {
  mode: string;
  oid: string;
}

/** Temporary index inside the git directory, so the user's index is never touched. */
const COMBINE_INDEX = "folio-combine-index";

/**
 * Brings a draft on top of the published version when its versions clash
 * with what others published. The draft's versions are combined into one, so
 * every clash is answered once, on the final content.
 *
 * Nothing is changed until `finish` is called with every answer, and then
 * only after a safety point.
 */
export class Combine {
  private readonly repo: Repository;

  constructor(
    private readonly git: GitRunner,
    private readonly safety: SafetyPoints = new SafetyPoints(git),
  ) {
    this.repo = new Repository(git);
  }

  /** Works out what can be merged automatically and what needs an answer. */
  async plan(upstreamRef: string, published: string): Promise<CombinePlan> {
    const head = await this.revParse("HEAD");
    const upstream = await this.revParse(upstreamRef);
    const { tree: mergedTree, conflicted } = await this.mergeTree(upstream, head);
    const base = await this.mergeBase(head, upstream);
    const alreadyPublished =
      conflicted.length === 0 && mergedTree === (await this.revParse(upstream, "tree"));

    const autoMerged: string[] = [];
    const conflicts: Conflict[] = [];
    for (const file of conflicted) {
      if (await this.isMadeUpPath(file, base, head, upstream)) {
        throw new CombineError("file-and-folder", fileAndFolderMessage(file));
      }
      const outcome = await this.resolveFile(file, base, head, upstream, {});
      if (outcome.kind === "content") autoMerged.push(file);
      else if (outcome.kind === "conflicts") conflicts.push(...outcome.conflicts.map((c) => ({ ...c, file, id: `${file}\u0000${c.id}` })));
    }

    const theirName = (
      await this.git.run(["--literal-pathspecs", "log", "-1", "--format=%an", `${base}..${upstream}`, "--", ...conflicted])
    ).stdout.trim();
    const versions = Number((await this.git.run(["rev-list", "--count", `${base}..${head}`])).stdout.trim());

    return { head, upstream, published, theirName, versions, autoMerged, conflicts, alreadyPublished };
  }

  /**
   * Applies the plan with the user's answers (conflict id → side): the draft
   * becomes one version on top of the published one. Returns the new commit.
   */
  async finish(plan: CombinePlan, answers: Readonly<Record<string, Side>>): Promise<string> {
    const head = await this.revParse("HEAD");
    if (head !== plan.head) {
      throw new CombineError("changed-meanwhile", "Your draft changed in the meantime. Sync again.");
    }
    if ((await this.repo.changedFiles()).length > 0) {
      throw new CombineError("unsaved-changes", "Save your changes as a version first, then sync.");
    }
    const unanswered = plan.conflicts.filter((c) => !answers[c.id]);
    if (unanswered.length > 0) {
      throw new CombineError("unanswered", "Choose a value for every change in conflict.");
    }

    const { upstream } = plan;
    const { tree: mergedTree, conflicted } = await this.mergeTree(upstream, head);
    const base = await this.mergeBase(head, upstream);

    const indexPath = (await this.git.run(["rev-parse", "--git-path", COMBINE_INDEX])).stdout.trim();
    const env = { GIT_INDEX_FILE: indexPath };
    let tree: string;
    try {
      await this.git.run(["read-tree", mergedTree], { env });
      for (const file of conflicted) {
        const prefix = `${file}\u0000`;
        const fileAnswers: Record<string, Side> = {};
        for (const [id, side] of Object.entries(answers)) {
          if (id.startsWith(prefix)) fileAnswers[id.slice(prefix.length)] = side;
        }
        if (await this.isMadeUpPath(file, base, head, upstream)) {
          throw new CombineError("file-and-folder", fileAndFolderMessage(file));
        }
        const outcome = await this.resolveFile(file, base, head, upstream, fileAnswers);
        if (outcome.kind === "conflicts") {
          throw new CombineError("changed-meanwhile", "The published version changed in the meantime. Sync again.");
        }
        const entry =
          outcome.kind === "content"
            ? { mode: outcome.mode, oid: await this.writeBlob(outcome.text) }
            : outcome.entry;
        if (entry) {
          await this.git.run(["update-index", "--add", "--cacheinfo", `${entry.mode},${entry.oid},${file}`], { env });
        } else {
          await this.git.run(["update-index", "--force-remove", "--", file], { env });
        }
      }
      tree = (await this.git.run(["write-tree"], { env })).stdout.trim();
    } finally {
      await this.git.run(["read-tree", "--empty"], { env, allowFailure: true });
    }

    // When nothing of the draft is left on top of the published version (its
    // pull request was squash-merged, or every answer was "theirs"), the draft
    // simply catches up instead of getting an empty version.
    let commit = upstream;
    if (tree !== (await this.revParse(upstream, "tree"))) {
      // The combined version keeps the user's own words: their messages, oldest first.
      const messages = (await this.git.run(["log", "--reverse", "--format=%B%x00", `${base}..${head}`])).stdout
        .split("\0")
        .map((m) => m.trim())
        .filter((m) => m.length > 0);
      commit = (
        await this.git.run(["commit-tree", tree, "-p", upstream, "-F", "-"], {
          input: `${messages.join("\n\n")}\n`,
        })
      ).stdout.trim();
    }

    const overwritten = await this.repo.untrackedFilesReplacedBy(commit);
    if (overwritten.length > 0) {
      throw new CombineError("would-overwrite", wouldOverwriteMessage(overwritten));
    }

    await this.safety.create("before-sync");
    // --keep refuses rather than overwrite anything unexpected.
    await this.git.run(["reset", "--quiet", "--keep", commit]);
    return commit;
  }

  private async resolveFile(
    file: string,
    base: string,
    head: string,
    upstream: string,
    answers: Readonly<Record<string, Side>>,
  ): Promise<
    | { kind: "content"; text: string; mode: string }
    | { kind: "entry"; entry: Entry | null }
    | { kind: "conflicts"; conflicts: (CsvConflict | JsonConflict | FileConflict)[] }
  > {
    const [b, m, t] = await Promise.all([
      this.entry(base, file),
      this.entry(head, file),
      this.entry(upstream, file),
    ]);

    const lower = file.toLowerCase();
    const merge = lower.endsWith(".csv") ? mergeCsv : lower.endsWith(".json") ? mergeJson : null;
    if (merge && b && m && t) {
      const [bt, mt, tt] = await Promise.all([this.readText(b.oid), this.readText(m.oid), this.readText(t.oid)]);
      // Only text Folio can read exactly is merged by structure; anything else
      // (an Excel "CSV" in Windows-1252, UTF-16…) gets the whole-file choice,
      // so its bytes are never re-encoded.
      if (bt !== null && mt !== null && tt !== null) {
        const result = merge(bt, mt, tt, { resolutions: answers });
        if (result.kind === "merged") return { kind: "content", text: result.text, mode: t.mode };
        if (result.kind === "conflicts") return { kind: "conflicts", conflicts: result.conflicts };
      }
    }

    // Whole-file choice: binaries, other formats, and CSV/JSON files that can't be merged by structure.
    const side = answers[""];
    if (side) return { kind: "entry", entry: side === "mine" ? m : t };
    return {
      kind: "conflicts",
      conflicts: [{ id: "", kind: "file", mine: m ? "changed" : "deleted", theirs: t ? "changed" : "deleted" }],
    };
  }

  /**
   * A file on one side and a folder of the same name on the other: merge-tree
   * moves the file aside under a name no side has ("report~1a2b3c"). Answering
   * a card about that name deleted one side's file, so Folio refuses instead.
   */
  private async isMadeUpPath(file: string, base: string, head: string, upstream: string): Promise<boolean> {
    const entries = await Promise.all([base, head, upstream].map((rev) => this.entry(rev, file)));
    return entries.every((entry) => entry === null);
  }

  /** `git merge-tree`: merges in memory, without touching files or index. */
  private async mergeTree(upstream: string, head: string): Promise<{ tree: string; conflicted: string[] }> {
    const result = await this.git.run(
      ["merge-tree", "--write-tree", "-z", "--name-only", upstream, head],
      { allowFailure: true },
    );
    if (result.exitCode > 1) throw new Error(`git merge-tree failed: ${result.stderr.trim()}`);
    const [tree = "", ...rest] = result.stdout.split("\0");
    const end = rest.indexOf("");
    const conflicted = [...new Set(end === -1 ? rest : rest.slice(0, end))];
    return { tree, conflicted };
  }

  private async entry(rev: string, file: string): Promise<Entry | null> {
    // Literal: a file named ":notes" or "*.csv" is that file, not a pattern.
    const result = await this.git.run(["--literal-pathspecs", "ls-tree", "-z", rev, "--", file]);
    const match = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(result.stdout);
    return match ? { mode: match[1]!, oid: match[2]! } : null;
  }

  /** A blob as text, or null when it isn't valid UTF-8 text (or has NUL bytes). */
  private async readText(oid: string): Promise<string | null> {
    const bytes = (await this.git.run(["cat-file", "blob", oid], { binary: true })).stdoutBytes;
    return bytes ? decodeUtf8(bytes) : null;
  }

  private async writeBlob(text: string): Promise<string> {
    const input = new TextEncoder().encode(text);
    return (await this.git.run(["hash-object", "-w", "--stdin"], { input })).stdout.trim();
  }

  private async revParse(rev: string, type: "commit" | "tree" = "commit"): Promise<string> {
    return (await this.git.run(["rev-parse", "--verify", `${rev}^{${type}}`])).stdout.trim();
  }

  private async mergeBase(a: string, b: string): Promise<string> {
    return (await this.git.run(["merge-base", a, b])).stdout.trim();
  }
}

/** Strict UTF-8 decoding that keeps a byte order mark; null when the bytes aren't UTF-8 text. */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

export function wouldOverwriteMessage(files: readonly string[]): string {
  const list = files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  return `These files on your computer would be replaced by published ones: ${list}. Move them somewhere else, then try again.`;
}

function fileAndFolderMessage(file: string): string {
  const name = file.replace(/~[0-9a-f]+$/, "");
  return `"${name}" is a file on one side and a folder on the other, which Folio can't combine. Nothing was changed. Ask a colleague to rename one of them, then try again.`;
}
