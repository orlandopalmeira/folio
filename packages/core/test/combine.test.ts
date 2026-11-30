import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Combine, CombineError, Drafts, Repository, SafetyPoints, Sync } from "../src/index.js";
import type { CombinePlan, SyncResult } from "../src/index.js";
import { NodeGitRunner } from "../src/node/index.js";
import { Sandbox } from "./helpers/sandbox.js";

const FEES = "currency,fee\nEUR,1.5\nUSD,1.2\nGBP,1.3\n";
const LIMITS = '{\n  "daily": {\n    "EUR": 10000,\n    "USD": 12000\n  },\n  "name": "limits"\n}\n';

describe("Combine (sync with clashes)", () => {
  let sandbox: Sandbox;
  let dir: string;
  let git: NodeGitRunner;
  let drafts: Drafts;
  let combine: Combine;
  let safety: SafetyPoints;

  beforeEach(async () => {
    sandbox = await Sandbox.create();
    const seed = await sandbox.clone("seed2");
    await writeFile(join(seed, "fees.csv"), FEES);
    await writeFile(join(seed, "logo.png"), "PNG v1");
    await writeFile(join(seed, "limits.json"), LIMITS);
    await writeFile(join(seed, "crlf.json"), `\uFEFF${LIMITS.replace(/\n/g, "\r\n")}`);
    await writeFile(join(seed, "Upper.JSON"), LIMITS);
    await writeFile(join(seed, "gone.json"), LIMITS);
    await writeFile(join(seed, "moved.json"), LIMITS);
    await sandbox.git(seed, "add", ".");
    await sandbox.git(seed, "commit", "-m", "More data");
    await sandbox.git(seed, "push", "origin", "main");

    dir = await sandbox.clone("ana");
    git = new NodeGitRunner(dir);
    drafts = new Drafts(git);
    safety = new SafetyPoints(git);
    combine = new Combine(git, safety);
    await drafts.create("December fees");
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  async function anaSaves(file: string, content: string, message = `Ana changes ${file}`) {
    await writeFile(join(dir, file), content);
    await drafts.saveVersion(message);
  }

  async function ritaPublishes(files: Record<string, string | null>) {
    const rita = await sandbox.clone(`rita-${Math.random()}`);
    await sandbox.git(rita, "config", "user.name", "Rita");
    for (const [file, content] of Object.entries(files)) {
      if (content === null) await rm(join(rita, file));
      else await writeFile(join(rita, file), content);
    }
    await sandbox.git(rita, "add", "--all");
    await sandbox.git(rita, "commit", "-m", "Rita publishes");
    await sandbox.git(rita, "push", "origin", "main");
  }

  async function syncConflict(): Promise<CombinePlan> {
    const result: SyncResult = await new Sync(git, safety).sync();
    if (result.kind !== "conflict") throw new Error(`expected a conflict, got ${result.kind}`);
    return result.plan;
  }

  const read = (file: string) => readFile(join(dir, file), "utf8");
  const log = async () => (await sandbox.git(dir, "log", "--format=%s", "origin/main~1..HEAD")).trim().split("\n");

  it("combines neighbouring CSV rows without asking", async () => {
    await anaSaves("fees.csv", FEES.replace("EUR,1.5", "EUR,1.6"));
    await ritaPublishes({ "fees.csv": FEES.replace("USD,1.2", "USD,1.9") });

    const plan = await syncConflict();
    expect(plan).toMatchObject({ autoMerged: ["fees.csv"], conflicts: [], versions: 1, theirName: "Rita" });

    await combine.finish(plan, {});
    expect(await read("fees.csv")).toBe("currency,fee\nEUR,1.6\nUSD,1.9\nGBP,1.3\n");
    expect(await sandbox.git(dir, "rev-parse", "HEAD~1")).toBe(await sandbox.git(dir, "rev-parse", "origin/main"));
    expect(await new Repository(git).status()).toMatchObject({ changedFiles: [], operationInProgress: false });
  });

  it("asks about the same cell, and uses the answer", async () => {
    await anaSaves("fees.csv", FEES.replace("EUR,1.5", "EUR,1.6"));
    await ritaPublishes({ "fees.csv": FEES.replace("EUR,1.5", "EUR,2.0") });

    const plan = await syncConflict();
    expect(plan.conflicts).toEqual([
      expect.objectContaining({ file: "fees.csv", kind: "cell", row: "EUR", column: "fee", mine: "1.6", theirs: "2.0" }),
    ]);

    await combine.finish(plan, { [plan.conflicts[0]!.id]: "mine" });
    expect(await read("fees.csv")).toBe(FEES.replace("EUR,1.5", "EUR,1.6"));
  });

  it("asks mine-or-theirs for files it can't merge by structure", async () => {
    await anaSaves("logo.png", "PNG ana");
    await ritaPublishes({ "logo.png": "PNG rita" });

    const plan = await syncConflict();
    expect(plan.conflicts).toEqual([
      expect.objectContaining({ file: "logo.png", kind: "file", mine: "changed", theirs: "changed" }),
    ]);

    await combine.finish(plan, { [plan.conflicts[0]!.id]: "theirs" });
    expect(await read("logo.png")).toBe("PNG rita");
  });

  it("handles a file one side deleted", async () => {
    await anaSaves("logo.png", "PNG ana");
    await ritaPublishes({ "logo.png": null });

    const plan = await syncConflict();
    expect(plan.conflicts).toEqual([expect.objectContaining({ kind: "file", mine: "changed", theirs: "deleted" })]);

    await combine.finish(plan, { [plan.conflicts[0]!.id]: "theirs" });
    await expect(read("logo.png")).rejects.toThrow();
    expect(await new Repository(git).changedFiles()).toEqual([]);
  });

  it("combines several versions into one, keeping every message", async () => {
    await anaSaves("logo.png", "PNG ana", "New logo");
    await anaSaves("fees.csv", FEES.replace("EUR,1.5", "EUR,1.6"), "EUR fee for December");
    await ritaPublishes({ "fees.csv": FEES.replace("USD,1.2", "USD,1.9") });

    const plan = await syncConflict();
    expect(plan.versions).toBe(2);
    await combine.finish(plan, {});

    expect(await log()).toEqual(["New logo", "Rita publishes"]);
    expect(await sandbox.git(dir, "log", "-1", "--format=%B")).toBe("New logo\n\nEUR fee for December\n\n");
    expect(await read("logo.png")).toBe("PNG ana");
    expect(await read("fees.csv")).toBe("currency,fee\nEUR,1.6\nUSD,1.9\nGBP,1.3\n");
  });

  it("leaves the draft untouched until finished, and can always be undone", async () => {
    await anaSaves("fees.csv", FEES.replace("EUR,1.5", "EUR,1.6"));
    const before = (await sandbox.git(dir, "rev-parse", "HEAD")).trim();
    await ritaPublishes({ "fees.csv": FEES.replace("EUR,1.5", "EUR,2.0") });

    const plan = await syncConflict();
    expect((await sandbox.git(dir, "rev-parse", "HEAD")).trim()).toBe(before);

    await combine.finish(plan, { [plan.conflicts[0]!.id]: "theirs" });
    const [point] = await safety.list("december-fees");
    expect(point!.head).toBe(before);
    await safety.restore(point!);
    expect((await sandbox.git(dir, "rev-parse", "HEAD")).trim()).toBe(before);
    expect(await read("fees.csv")).toBe(FEES.replace("EUR,1.5", "EUR,1.6"));
  });

  it("refuses unanswered conflicts, and a draft that moved since the plan", async () => {
    await anaSaves("fees.csv", FEES.replace("EUR,1.5", "EUR,1.6"));
    await ritaPublishes({ "fees.csv": FEES.replace("EUR,1.5", "EUR,2.0") });
    const plan = await syncConflict();

    await expect(combine.finish(plan, {})).rejects.toMatchObject({ code: "unanswered" });
    await anaSaves("limits.json", "{}\n");
    const error = await combine.finish(plan, { [plan.conflicts[0]!.id]: "mine" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CombineError);
    expect((error as CombineError).code).toBe("changed-meanwhile");
  });

  it("combines neighbouring JSON keys without asking", async () => {
    await anaSaves("limits.json", LIMITS.replace("10000", "11000"));
    await ritaPublishes({ "limits.json": LIMITS.replace("12000", "13000") });

    const plan = await syncConflict();
    expect(plan).toMatchObject({ autoMerged: ["limits.json"], conflicts: [], versions: 1, theirName: "Rita" });

    await combine.finish(plan, {});
    expect(await read("limits.json")).toBe(LIMITS.replace("10000", "11000").replace("12000", "13000"));
    expect(await new Repository(git).status()).toMatchObject({ changedFiles: [], operationInProgress: false });
  });

  describe("the same JSON value changed differently", () => {
    it.each([
      ["mine", "11000"],
      ["theirs", "9000"],
    ] as const)("keeps %s when asked", async (side, value) => {
      await anaSaves("limits.json", LIMITS.replace("10000", "11000"));
      await ritaPublishes({ "limits.json": LIMITS.replace("10000", "9000") });

      const plan = await syncConflict();
      expect(plan.conflicts).toEqual([
        expect.objectContaining({
          file: "limits.json",
          kind: "value",
          path: ["daily", "EUR"],
          base: "10000",
          mine: "11000",
          theirs: "9000",
        }),
      ]);
      // The id is prefixed with the file name and still routes to the right file.
      expect(plan.conflicts[0]!.id.startsWith("limits.json\u0000")).toBe(true);

      await combine.finish(plan, { [plan.conflicts[0]!.id]: side });
      expect(await read("limits.json")).toBe(LIMITS.replace("10000", value));
    });
  });

  it("asks mine-or-theirs when a JSON file is invalid on one side", async () => {
    await anaSaves("limits.json", LIMITS.replace("10000", "11000").replace("12000", "12000,"));
    await ritaPublishes({ "limits.json": LIMITS.replace("12000", "13000") });

    const plan = await syncConflict();
    expect(plan.conflicts).toEqual([
      expect.objectContaining({ file: "limits.json", kind: "file", mine: "changed", theirs: "changed" }),
    ]);

    await combine.finish(plan, { [plan.conflicts[0]!.id]: "theirs" });
    expect(await read("limits.json")).toBe(LIMITS.replace("12000", "13000"));
  });

  it("answers a CSV clash and a JSON clash in the same sync", async () => {
    await writeFile(join(dir, "fees.csv"), FEES.replace("EUR,1.5", "EUR,1.6"));
    await writeFile(join(dir, "limits.json"), LIMITS.replace("10000", "11000"));
    await drafts.saveVersion("Ana changes both");
    await ritaPublishes({
      "fees.csv": FEES.replace("EUR,1.5", "EUR,2.0"),
      "limits.json": LIMITS.replace("10000", "9000"),
    });

    const plan = await syncConflict();
    expect(plan.conflicts.map((c) => [c.file, c.kind]).sort()).toEqual([
      ["fees.csv", "cell"],
      ["limits.json", "value"],
    ]);

    const answers: Record<string, "mine" | "theirs"> = {};
    for (const c of plan.conflicts) answers[c.id] = c.file === "fees.csv" ? "theirs" : "mine";
    await combine.finish(plan, answers);
    expect(await read("fees.csv")).toBe(FEES.replace("EUR,1.5", "EUR,2.0"));
    expect(await read("limits.json")).toBe(LIMITS.replace("10000", "11000"));
  });

  it("keeps CRLF line endings and the byte order mark when merging JSON", async () => {
    const crlf = (text: string) => `\uFEFF${text.replace(/\n/g, "\r\n")}`;
    await anaSaves("crlf.json", crlf(LIMITS.replace("10000", "11000")));
    await ritaPublishes({ "crlf.json": crlf(LIMITS.replace("12000", "13000")) });

    const plan = await syncConflict();
    expect(plan.autoMerged).toEqual(["crlf.json"]);
    await combine.finish(plan, {});
    expect(await read("crlf.json")).toBe(crlf(LIMITS.replace("10000", "11000").replace("12000", "13000")));
  });

  it("merges JSON files with an upper-case extension", async () => {
    await anaSaves("Upper.JSON", LIMITS.replace("10000", "11000"));
    await ritaPublishes({ "Upper.JSON": LIMITS.replace("12000", "13000") });

    const plan = await syncConflict();
    expect(plan).toMatchObject({ autoMerged: ["Upper.JSON"], conflicts: [] });
    await combine.finish(plan, {});
    expect(await read("Upper.JSON")).toBe(LIMITS.replace("10000", "11000").replace("12000", "13000"));
  });

  it("asks for the whole file when one side emptied a JSON file", async () => {
    await anaSaves("limits.json", "");
    await ritaPublishes({ "limits.json": LIMITS.replace("12000", "13000") });

    const plan = await syncConflict();
    expect(plan.conflicts).toEqual([expect.objectContaining({ file: "limits.json", kind: "file" })]);
    await combine.finish(plan, { [plan.conflicts[0]!.id]: "theirs" });
    expect(await read("limits.json")).toBe(LIMITS.replace("12000", "13000"));
  });

  it.each([
    ["mine", false],
    ["theirs", true],
  ] as const)("asks for the whole file when a JSON file is deleted on one side and changed on the other (%s)", async (side, exists) => {
    await rm(join(dir, "gone.json"));
    await drafts.saveVersion("Ana removes gone.json");
    await ritaPublishes({ "gone.json": LIMITS.replace("12000", "13000") });

    const plan = await syncConflict();
    expect(plan.conflicts).toEqual([
      expect.objectContaining({ file: "gone.json", kind: "file", mine: "deleted", theirs: "changed" }),
    ]);
    await combine.finish(plan, { [plan.conflicts[0]!.id]: side });
    await expect(read("gone.json").then(() => true, () => false)).resolves.toBe(exists);
  });

  it("stays safe when a JSON file is renamed on one side and edited on the other", async () => {
    await sandbox.git(dir, "mv", "moved.json", "renamed.json");
    await writeFile(join(dir, "renamed.json"), LIMITS.replace("10000", "11000"));
    await drafts.saveVersion("Ana renames moved.json");
    await ritaPublishes({ "moved.json": LIMITS.replace("12000", "13000") });

    const plan = await syncConflict();
    const answers = Object.fromEntries(plan.conflicts.map((c) => [c.id, "theirs" as const]));
    await combine.finish(plan, answers);
    for (const file of ["renamed.json", "moved.json"]) {
      const text = await read(file).catch(() => null);
      if (text !== null) expect(() => JSON.parse(text)).not.toThrow();
    }
    expect(await new Repository(git).status()).toMatchObject({ changedFiles: [], operationInProgress: false });
  });

  describe("review regressions", () => {
    it("never re-encodes a CSV that isn't UTF-8 (Excel's Windows-1252): whole-file choice, bytes intact", async () => {
      const latin1 = (text: string) => Buffer.from(text, "latin1");
      const base = "id,name,fee\nEUR,Euro \xe9,1.5\nUSD,D\xf3lar,1.2\n";
      const rita = await sandbox.clone("rita-latin1");
      await writeFile(join(rita, "excel.csv"), latin1(base));
      await sandbox.git(rita, "add", "excel.csv");
      await sandbox.git(rita, "commit", "-m", "Excel file");
      await sandbox.git(rita, "push", "origin", "main");
      await new Sync(git, safety).sync();

      const mine = latin1(base.replace("1.5", "1.6"));
      await writeFile(join(dir, "excel.csv"), mine);
      await drafts.saveVersion("Ana changes EUR");
      await writeFile(join(rita, "excel.csv"), latin1(base.replace("1.2", "1.9")));
      await sandbox.git(rita, "commit", "-am", "Rita changes USD");
      await sandbox.git(rita, "push", "origin", "main");

      const plan = await syncConflict();
      expect(plan.autoMerged).toEqual([]);
      expect(plan.conflicts).toEqual([expect.objectContaining({ file: "excel.csv", kind: "file" })]);
      await combine.finish(plan, { [plan.conflicts[0]!.id]: "mine" });
      expect(await readFile(join(dir, "excel.csv"))).toEqual(mine);
    });

    // Windows doesn't allow ":" in file names, so the problem can't happen there.
    it.skipIf(process.platform === "win32")("treats a file named with a leading ':' as that file, not a git pattern", async () => {
      const rita = await sandbox.clone("rita-colon");
      await writeFile(join(rita, ":notes.txt"), "a\nb\nc\n");
      await sandbox.git(rita, "add", "--", ":(literal):notes.txt");
      await sandbox.git(rita, "commit", "-m", "Notes");
      await sandbox.git(rita, "push", "origin", "main");
      await new Sync(git, safety).sync();

      await anaSaves(":notes.txt", "a\nANA\nc\n");
      await writeFile(join(rita, ":notes.txt"), "a\nRITA\nc\n");
      await sandbox.git(rita, "commit", "-am", "Rita edits notes");
      await sandbox.git(rita, "push", "origin", "main");

      const plan = await syncConflict();
      expect(plan.conflicts).toEqual([
        expect.objectContaining({ file: ":notes.txt", kind: "file", mine: "changed", theirs: "changed" }),
      ]);
      await combine.finish(plan, { [plan.conflicts[0]!.id]: "mine" });
      expect(await read(":notes.txt")).toBe("a\nANA\nc\n");
    });

    it("recognises a squash-merged draft and catches up instead of making an empty version", async () => {
      await anaSaves("fees.csv", FEES.replace("EUR,1.5", "EUR,1.6"), "EUR fee");
      await anaSaves("fees.csv", FEES.replace("EUR,1.5", "EUR,1.7"), "EUR fee, take two");
      // GitHub squash-merges the pull request: one commit with the draft's final content.
      await ritaPublishes({ "fees.csv": FEES.replace("EUR,1.5", "EUR,1.7") });

      const plan = await syncConflict();
      expect(plan).toMatchObject({ alreadyPublished: true, conflicts: [] });
      await combine.finish(plan, {});

      expect((await sandbox.git(dir, "rev-parse", "HEAD")).trim()).toBe(
        (await sandbox.git(dir, "rev-parse", "origin/main")).trim(),
      );
      expect(await read("fees.csv")).toBe(FEES.replace("EUR,1.5", "EUR,1.7"));
    });

    it("refuses to replace a file the user's .gitignore hides, and changes nothing", async () => {
      await writeFile(join(dir, ".git", "info", "exclude"), "local.csv\n");
      await writeFile(join(dir, "local.csv"), "my private notes\n");
      await anaSaves("limits.json", LIMITS.replace("10000", "11000"));
      await ritaPublishes({ "local.csv": "published\n" });
      const before = (await sandbox.git(dir, "rev-parse", "HEAD")).trim();

      const error = await new Sync(git, safety).sync().catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "would-overwrite" });
      expect((error as Error).message).toContain("local.csv");
      expect(await read("local.csv")).toBe("my private notes\n");
      expect((await sandbox.git(dir, "rev-parse", "HEAD")).trim()).toBe(before);
    });

    it("refuses at Finish too when an ignored file would be replaced", async () => {
      await writeFile(join(dir, ".git", "info", "exclude"), "local.csv\n");
      await anaSaves("fees.csv", FEES.replace("EUR,1.5", "EUR,1.6"));
      await ritaPublishes({ "fees.csv": FEES.replace("USD,1.2", "USD,1.9") });
      const plan = await syncConflict();
      // Between the plan and Finish, Rita publishes nothing new, but Ana's machine
      // gets an ignored file at a path the published version adds.
      await ritaPublishes({ "local.csv": "published\n" });
      await writeFile(join(dir, "local.csv"), "mine\n");
      const fresh = await syncConflict().catch((e: unknown) => e);
      expect(fresh).toMatchObject({ code: "would-overwrite" });
      void plan;
      expect(await read("local.csv")).toBe("mine\n");
    });
  });
});
