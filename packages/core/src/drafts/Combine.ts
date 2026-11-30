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
}

export type CombineErrorCode = "changed-meanwhile" | "unanswered" | "unsaved-changes";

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
    const { conflicted } = await this.mergeTree(upstream, head);
    const base = await this.mergeBase(head, upstream);

    const autoMerged: string[] = [];
    const conflicts: Conflict[] = [];
    for (const file of conflicted) {
      const outcome = await this.resolveFile(file, base, head, upstream, {});
      if (outcome.kind === "content") autoMerged.push(file);
      else if (outcome.kind === "conflicts") conflicts.push(...outcome.conflicts.map((c) => ({ ...c, file, id: `${file}\u0000${c.id}` })));
    }

    const theirName = (
      await this.git.run(["log", "-1", "--format=%an", `${base}..${upstream}`, "--", ...conflicted])
    ).stdout.trim();
    const versions = Number((await this.git.run(["rev-list", "--count", `${base}..${head}`])).stdout.trim());

    return { head, upstream, published, theirName, versions, autoMerged, conflicts };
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

    // The combined version keeps the user's own words: their messages, oldest first.
    const messages = (await this.git.run(["log", "--reverse", "--format=%B%x00", `${base}..${head}`])).stdout
      .split("\0")
      .map((m) => m.trim())
      .filter((m) => m.length > 0);
    const commit = (
      await this.git.run(["commit-tree", tree, "-p", upstream, "-F", "-"], {
        input: `${messages.join("\n\n")}\n`,
      })
    ).stdout.trim();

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

    if (file.toLowerCase().endsWith(".csv") && b && m && t) {
      const [bt, mt, tt] = await Promise.all([this.readBlob(b.oid), this.readBlob(m.oid), this.readBlob(t.oid)]);
      const result = mergeCsv(bt, mt, tt, { resolutions: answers });
      if (result.kind === "merged") return { kind: "content", text: result.text, mode: t.mode };
      if (result.kind === "conflicts") return { kind: "conflicts", conflicts: result.conflicts };
    }

    if (file.toLowerCase().endsWith(".json") && b && m && t) {
      const [bt, mt, tt] = await Promise.all([this.readBlob(b.oid), this.readBlob(m.oid), this.readBlob(t.oid)]);
      const result = mergeJson(bt, mt, tt, { resolutions: answers });
      if (result.kind === "merged") return { kind: "content", text: result.text, mode: t.mode };
      if (result.kind === "conflicts") return { kind: "conflicts", conflicts: result.conflicts };
    }

    // Whole-file choice: binaries, other formats, and CSV/JSON files that can't be merged by structure.
    const side = answers[""];
    if (side) return { kind: "entry", entry: side === "mine" ? m : t };
    return {
      kind: "conflicts",
      conflicts: [{ id: "", kind: "file", mine: m ? "changed" : "deleted", theirs: t ? "changed" : "deleted" }],
    };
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
    const result = await this.git.run(["ls-tree", "-z", rev, "--", file]);
    const match = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(result.stdout);
    return match ? { mode: match[1]!, oid: match[2]! } : null;
  }

  private async readBlob(oid: string): Promise<string> {
    return (await this.git.run(["cat-file", "blob", oid])).stdout;
  }

  private async writeBlob(text: string): Promise<string> {
    return (await this.git.run(["hash-object", "-w", "--stdin"], { input: text })).stdout.trim();
  }

  private async revParse(rev: string): Promise<string> {
    return (await this.git.run(["rev-parse", "--verify", `${rev}^{commit}`])).stdout.trim();
  }

  private async mergeBase(a: string, b: string): Promise<string> {
    return (await this.git.run(["merge-base", a, b])).stdout.trim();
  }
}
