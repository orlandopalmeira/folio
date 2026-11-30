import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Repository } from "../src/index.js";
import { NodeGitRunner } from "../src/node/index.js";
import { Sandbox } from "./helpers/sandbox.js";

describe("Repository", () => {
  let sandbox: Sandbox;
  let dir: string;
  let repo: Repository;

  beforeEach(async () => {
    sandbox = await Sandbox.create();
    dir = await sandbox.clone("ana");
    repo = new Repository(new NodeGitRunner(dir));
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("reports a clean clone on main", async () => {
    expect(await repo.status()).toEqual({
      branch: "main",
      changedFiles: [],
      deletedFiles: [],
      skippedFiles: [],
      operationInProgress: false,
    });
  });

  it("lists edited and new files", async () => {
    await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
    await writeFile(join(dir, "limits ção.json"), "{}\n");
    expect((await repo.changedFiles()).sort()).toEqual(["fees.csv", "limits ção.json"]);
  });

  it("knows the remote's default branch", async () => {
    expect(await repo.defaultBranch()).toBe("main");
  });

  /** Ana and Rui both change EUR; Rui pushes first. */
  async function conflictingChanges(): Promise<void> {
    const rui = await sandbox.clone("rui");
    await writeFile(join(rui, "fees.csv"), "currency,fee\nEUR,2.0\n");
    await sandbox.git(rui, "commit", "-am", "Rui changes EUR");
    await sandbox.git(rui, "push", "origin", "main");

    await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
    await sandbox.git(dir, "commit", "-am", "Ana changes EUR");
    await sandbox.git(dir, "fetch", "origin");
  }

  it("detects an interrupted rebase", async () => {
    await conflictingChanges();
    await new NodeGitRunner(dir).run(["rebase", "origin/main"], { allowFailure: true });

    expect(await repo.isOperationInProgress()).toBe(true);
    expect(await repo.currentBranch()).toBeNull();
  });

  it("detects an interrupted merge", async () => {
    await conflictingChanges();
    await new NodeGitRunner(dir).run(["merge", "origin/main"], { allowFailure: true });

    expect(await repo.isOperationInProgress()).toBe(true);
  });

  it("knows a rebase is over once it has been finished", async () => {
    await conflictingChanges();
    await new NodeGitRunner(dir).run(["rebase", "origin/main"], { allowFailure: true });
    await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
    await sandbox.git(dir, "add", "fees.csv");
    await sandbox.git(dir, "rebase", "--continue");

    expect(await repo.isOperationInProgress()).toBe(false);
  });

  it("ignores a stale REBASE_HEAD left behind by an old rebase", async () => {
    // Git does not always delete REBASE_HEAD when a rebase ends. A leftover one
    // made Folio claim an update was interrupted in a perfectly clean repository.
    await sandbox.git(dir, "update-ref", "REBASE_HEAD", "HEAD");

    expect(await repo.isOperationInProgress()).toBe(false);
    expect(await repo.status()).toMatchObject({ branch: "main", operationInProgress: false });
  });

  it("leaves lock files, system clutter and likely secrets out, and reports deleted files", async () => {
    await writeFile(join(dir, "~$fees.xlsx"), "lock");
    await writeFile(join(dir, ".DS_Store"), "x");
    await writeFile(join(dir, ".env"), "API_KEY=secret");
    await writeFile(join(dir, "rates.csv"), "a\n");
    await rm(join(dir, "fees.csv"));

    expect(await repo.status()).toMatchObject({
      changedFiles: expect.arrayContaining(["fees.csv", "rates.csv"]),
      deletedFiles: ["fees.csv"],
      skippedFiles: expect.arrayContaining([".DS_Store", ".env", "~$fees.xlsx"]),
    });
    expect((await repo.changedFiles()).sort()).toEqual(["fees.csv", "rates.csv"]);
  });
});
