import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Combine, CombineError, Drafts, Repository, SafetyPoints, Sync } from "../src/index.js";
import type { CombinePlan, SyncResult } from "../src/index.js";
import { NodeGitRunner } from "../src/node/index.js";
import { Sandbox } from "./helpers/sandbox.js";

const FEES = "currency,fee\nEUR,1.5\nUSD,1.2\nGBP,1.3\n";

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
});
