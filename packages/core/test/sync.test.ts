import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Drafts, Repository, SafetyPoints, Sync, SyncError } from "../src/index.js";
import { NodeGitRunner } from "../src/node/index.js";
import { Sandbox } from "./helpers/sandbox.js";

describe("Sync", () => {
  let sandbox: Sandbox;
  let dir: string;
  let git: NodeGitRunner;
  let sync: Sync;
  let repo: Repository;
  let safety: SafetyPoints;

  beforeEach(async () => {
    sandbox = await Sandbox.create();
    dir = await sandbox.clone("ana");
    git = new NodeGitRunner(dir);
    safety = new SafetyPoints(git);
    sync = new Sync(git, safety);
    repo = new Repository(git);
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  async function expectSyncError(promise: Promise<unknown>, code: string): Promise<void> {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).code).toBe(code);
  }

  /** Rui publishes a new version of a file on main. */
  async function ruiPublishes(file: string, content: string): Promise<void> {
    const rui = await sandbox.clone(`rui-${Date.now()}-${Math.random()}`);
    await writeFile(join(rui, file), content);
    await sandbox.git(rui, "add", file);
    await sandbox.git(rui, "commit", "-m", `Rui changes ${file}`);
    await sandbox.git(rui, "push", "origin", "main");
  }

  /** Ana creates a draft and saves a version changing `file`. */
  async function anaSaves(file: string, content: string): Promise<void> {
    const drafts = new Drafts(git);
    if ((await repo.currentBranch()) === "main") await drafts.create("December fees");
    await writeFile(join(dir, file), content);
    await drafts.saveVersion(`Ana changes ${file}`);
  }

  const read = (file: string) => readFile(join(dir, file), "utf8");
  const head = async () => (await sandbox.git(dir, "rev-parse", "HEAD")).trim();

  describe("status", () => {
    it("counts versions on each side after a fetch", async () => {
      await anaSaves("limits.json", "{}\n");
      await ruiPublishes("fees.csv", "currency,fee\nEUR,2.0\n");
      await ruiPublishes("rates.csv", "x\n");

      expect(await sync.status()).toEqual({ published: "main", ahead: 1, behind: 0 });
      await sync.fetch();
      expect(await sync.status()).toEqual({ published: "main", ahead: 1, behind: 2 });
    });
  });

  describe("sync on a draft", () => {
    it("does nothing when already up to date", async () => {
      await anaSaves("limits.json", "{}\n");
      const before = await head();

      expect(await sync.sync()).toEqual({ kind: "up-to-date" });
      expect(await head()).toBe(before);
      expect(await safety.list()).toEqual([]);
    });

    it("puts the draft's versions on top of what others published", async () => {
      await anaSaves("limits.json", "{}\n");
      await ruiPublishes("fees.csv", "currency,fee\nEUR,2.0\n");

      const result = await sync.sync();

      expect(result.kind).toBe("synced");
      expect(await read("fees.csv")).toBe("currency,fee\nEUR,2.0\n");
      expect(await read("limits.json")).toBe("{}\n");
      expect(await sync.status()).toEqual({ published: "main", ahead: 1, behind: 0 });
      expect(await repo.currentBranch()).toBe("december-fees");
    });

    it("takes a safety point that brings back the draft as it was", async () => {
      await anaSaves("limits.json", "{}\n");
      const before = await head();
      await ruiPublishes("fees.csv", "currency,fee\nEUR,2.0\n");

      const result = await sync.sync();
      if (result.kind !== "synced" || !result.safetyPoint) throw new Error("expected a safety point");
      expect(result.safetyPoint.reason).toBe("before-sync");

      await safety.restore(result.safetyPoint);
      expect(await head()).toBe(before);
      expect(await read("fees.csv")).toBe("currency,fee\nEUR,1.5\n");
    });

    it("on a conflict, changes nothing and names the files", async () => {
      await anaSaves("fees.csv", "currency,fee\nEUR,1.6\n");
      const before = await head();
      await ruiPublishes("fees.csv", "currency,fee\nEUR,2.0\n");

      const result = await sync.sync();

      expect(result).toMatchObject({ kind: "conflict", files: ["fees.csv"] });
      expect(await head()).toBe(before);
      expect(await read("fees.csv")).toBe("currency,fee\nEUR,1.6\n");
      expect(await repo.status()).toEqual({
        branch: "december-fees",
        changedFiles: [],
        operationInProgress: false,
      });
    });

    it("on a conflict in a later version, still puts everything back", async () => {
      await anaSaves("limits.json", "{}\n");
      await anaSaves("fees.csv", "currency,fee\nEUR,1.6\n");
      const before = await head();
      await ruiPublishes("fees.csv", "currency,fee\nEUR,2.0\n");

      expect((await sync.sync()).kind).toBe("conflict");
      expect(await head()).toBe(before);
      expect(await repo.isOperationInProgress()).toBe(false);
    });

    it("asks to save unsaved changes first, and touches nothing", async () => {
      await anaSaves("limits.json", "{}\n");
      await ruiPublishes("fees.csv", "currency,fee\nEUR,2.0\n");
      await writeFile(join(dir, "limits.json"), '{"eur": 1}\n');

      await expectSyncError(sync.sync(), "unsaved-changes");
      expect(await read("limits.json")).toBe('{"eur": 1}\n');
      expect(await read("fees.csv")).toBe("currency,fee\nEUR,1.5\n");
    });

    it("says so when GitHub can't be reached", async () => {
      await anaSaves("limits.json", "{}\n");
      await rm(sandbox.remote, { recursive: true, force: true });

      await expectSyncError(sync.sync(), "offline");
    });
  });

  describe("sync on the published version", () => {
    it("moves forward, keeping unsaved edits to other files", async () => {
      await writeFile(join(dir, "limits.json"), "{}\n");
      await ruiPublishes("fees.csv", "currency,fee\nEUR,2.0\n");

      expect((await sync.sync()).kind).toBe("synced");
      expect(await read("fees.csv")).toBe("currency,fee\nEUR,2.0\n");
      expect(await repo.changedFiles()).toEqual(["limits.json"]);
    });

    it("refuses when unsaved edits would be overwritten", async () => {
      await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
      await ruiPublishes("fees.csv", "currency,fee\nEUR,2.0\n");

      await expectSyncError(sync.sync(), "unsaved-changes");
      expect(await read("fees.csv")).toBe("currency,fee\nEUR,1.6\n");
    });
  });
});
