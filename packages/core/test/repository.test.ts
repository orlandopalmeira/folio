import { writeFile } from "node:fs/promises";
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

  it("detects an interrupted rebase", async () => {
    const rui = await sandbox.clone("rui");
    await writeFile(join(rui, "fees.csv"), "currency,fee\nEUR,2.0\n");
    await sandbox.git(rui, "commit", "-am", "Rui changes EUR");
    await sandbox.git(rui, "push", "origin", "main");

    await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
    await sandbox.git(dir, "commit", "-am", "Ana changes EUR");
    await sandbox.git(dir, "fetch", "origin");
    await new NodeGitRunner(dir).run(["rebase", "origin/main"], { allowFailure: true });

    expect(await repo.isOperationInProgress()).toBe(true);
    expect(await repo.currentBranch()).toBeNull();
  });
});
