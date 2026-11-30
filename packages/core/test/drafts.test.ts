import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DraftError, Drafts, Repository } from "../src/index.js";
import { NodeGitRunner } from "../src/node/index.js";
import { Sandbox } from "./helpers/sandbox.js";

describe("Drafts", () => {
  let sandbox: Sandbox;
  let dir: string;
  let drafts: Drafts;
  let repo: Repository;

  beforeEach(async () => {
    sandbox = await Sandbox.create();
    dir = await sandbox.clone("ana");
    const git = new NodeGitRunner(dir);
    drafts = new Drafts(git);
    repo = new Repository(git);
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  async function expectDraftError(promise: Promise<unknown>, code: string): Promise<void> {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DraftError);
    expect((error as DraftError).code).toBe(code);
  }

  /** Rui publishes a change Ana doesn't have yet. */
  async function publishedByRui(content: string): Promise<void> {
    const rui = await sandbox.clone("rui");
    await writeFile(join(rui, "fees.csv"), content);
    await sandbox.git(rui, "commit", "-am", "Rui publishes");
    await sandbox.git(rui, "push", "origin", "main");
  }

  describe("create", () => {
    it("creates a branch named after the title, with the team's prefix", async () => {
      const draft = await drafts.create("Taxas de Dezembro!", { prefix: "feature/" });

      expect(draft).toEqual({ branch: "feature/taxas-de-dezembro", fromLatest: true });
      expect(await repo.currentBranch()).toBe("feature/taxas-de-dezembro");
    });

    it("starts from the latest published version, even if the local copy is behind", async () => {
      await publishedByRui("currency,fee\nEUR,2.0\n");

      await drafts.create("December fees");

      expect(await readFile(join(dir, "fees.csv"), "utf8")).toBe("currency,fee\nEUR,2.0\n");
      expect(await sandbox.git(dir, "rev-parse", "HEAD")).toBe(
        await sandbox.git(dir, "rev-parse", "origin/main"),
      );
    });

    it("does not link the draft to the published branch", async () => {
      await drafts.create("December fees");

      const upstream = await new NodeGitRunner(dir).run(
        ["rev-parse", "--abbrev-ref", "@{upstream}"],
        { allowFailure: true },
      );
      expect(upstream.exitCode).not.toBe(0);
    });

    it("brings unsaved changes along into the new draft", async () => {
      await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
      await writeFile(join(dir, "limits.json"), "{}\n");

      await drafts.create("December fees");

      expect(await readFile(join(dir, "fees.csv"), "utf8")).toBe("currency,fee\nEUR,1.6\n");
      expect((await repo.changedFiles()).sort()).toEqual(["fees.csv", "limits.json"]);
    });

    it("keeps unsaved changes that clash with newer published ones, starting from the local copy", async () => {
      await publishedByRui("currency,fee\nEUR,2.0\n");
      await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");

      const draft = await drafts.create("December fees");

      expect(draft.fromLatest).toBe(false);
      expect(await repo.currentBranch()).toBe("december-fees");
      expect(await readFile(join(dir, "fees.csv"), "utf8")).toBe("currency,fee\nEUR,1.6\n");
    });

    it("works offline", async () => {
      await rm(sandbox.remote, { recursive: true, force: true });

      const draft = await drafts.create("December fees");

      expect(draft.branch).toBe("december-fees");
      expect(await repo.currentBranch()).toBe("december-fees");
    });

    it("refuses a title without letters or numbers", async () => {
      await expectDraftError(drafts.create("  !!! "), "empty-title");
      expect(await repo.currentBranch()).toBe("main");
    });

    it("numbers a name that already exists locally (e.g. last month's draft)", async () => {
      await sandbox.git(dir, "branch", "december-fees");
      expect((await drafts.create("December fees")).branch).toBe("december-fees-2");
      expect(await repo.currentBranch()).toBe("december-fees-2");
    });

    it("numbers a name a colleague already published", async () => {
      const rui = await sandbox.clone("rui");
      await sandbox.git(rui, "switch", "-c", "december-fees");
      await sandbox.git(rui, "push", "origin", "december-fees");
      await sandbox.git(dir, "branch", "december-fees-2");

      expect((await drafts.create("December fees")).branch).toBe("december-fees-3");
    });

    it("accepts titles in any script and keeps long names short", async () => {
      expect((await drafts.create("Отчёт за май", { prefix: "feature/" })).branch).toBe("feature/отчёт-за-май");
      await sandbox.git(dir, "switch", "main");
      const long = await drafts.create("Quarterly review of every fee ".repeat(12));
      expect(long.branch.length).toBeLessThanOrEqual(60);
      expect(long.branch).toMatch(/^quarterly-review-of-every-fee/);
    });
  });

  describe("saveVersion", () => {
    beforeEach(async () => {
      await drafts.create("December fees");
    });

    it("saves edited, new and deleted files as one version", async () => {
      await writeFile(join(dir, "extra.csv"), "a\n");
      await sandbox.git(dir, "add", "extra.csv");
      await sandbox.git(dir, "commit", "-m", "Add extra");

      await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
      await writeFile(join(dir, "limits.json"), "{}\n");
      await rm(join(dir, "extra.csv"));

      await drafts.saveVersion("Update EUR fee");

      expect(await repo.changedFiles()).toEqual([]);
      const files = await sandbox.git(dir, "show", "--name-status", "--format=", "HEAD");
      expect(files.trim().split("\n").sort()).toEqual(["A\tlimits.json", "D\textra.csv", "M\tfees.csv"]);
    });

    it("uses the user's message exactly, including lines starting with #", async () => {
      await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");

      await drafts.saveVersion("  #12 December fees\n\nApproved by Rita – \"final\"  ");

      expect(await sandbox.git(dir, "log", "-1", "--format=%B")).toBe(
        '#12 December fees\n\nApproved by Rita – "final"\n\n',
      );
    });

    it("refuses an empty message", async () => {
      await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
      await expectDraftError(drafts.saveVersion("   \n "), "empty-message");
      expect(await repo.changedFiles()).toEqual(["fees.csv"]);
    });

    it("refuses when there is nothing to save", async () => {
      await expectDraftError(drafts.saveVersion("Nothing"), "nothing-to-save");
    });

    it("never saves directly on the published version", async () => {
      await sandbox.git(dir, "switch", "main");
      await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");

      await expectDraftError(drafts.saveVersion("Sneaky"), "on-published-version");
      expect(await sandbox.git(dir, "rev-list", "--count", "main")).toBe("1\n");
    });
  });

  it("never puts lock files, clutter or likely secrets in a version", async () => {
    await drafts.create("December fees");
    await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
    await writeFile(join(dir, "~$fees.xlsx"), "lock");
    await writeFile(join(dir, ".env"), "API_KEY=secret");
    await drafts.saveVersion("EUR fee");

    const files = (await sandbox.git(dir, "show", "--name-only", "--format=", "HEAD")).trim().split("\n");
    expect(files).toEqual(["fees.csv"]);
    await expect(drafts.saveVersion("only junk left")).rejects.toMatchObject({ code: "nothing-to-save" });
  });
});
