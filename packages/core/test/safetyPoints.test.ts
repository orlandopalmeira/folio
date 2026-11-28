import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafetyPointError, SafetyPoints, SAFETY_POINTS_NAMESPACE } from "../src/index.js";
import { NodeGitRunner } from "../src/node/index.js";
import { Sandbox } from "./helpers/sandbox.js";

describe("SafetyPoints", () => {
  let sandbox: Sandbox;
  let dir: string;
  let git: NodeGitRunner;
  let clock: number;
  let safety: SafetyPoints;

  const read = (file: string) => readFile(join(dir, file), "utf8");
  const write = (file: string, content: string) => writeFile(join(dir, file), content);
  const sh = (...args: string[]) => sandbox.git(dir, ...args);
  const tick = () => new Date((clock += 1000));

  beforeEach(async () => {
    sandbox = await Sandbox.create();
    dir = await sandbox.clone("ana");
    git = new NodeGitRunner(dir);
    clock = Date.parse("2026-12-01T10:00:00Z");
    safety = new SafetyPoints(git, { now: tick });
    await sh("switch", "-c", "feature/december-fees");
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("captures unsaved edits, new files and deletions without touching anything", async () => {
    await write("fees.csv", "currency,fee\nEUR,1.6\n");
    await write("limits.json", '{ "eur": 100 }\n');
    await sh("add", "fees.csv"); // a staged change must stay staged
    const statusBefore = await sh("status", "--porcelain");
    const headBefore = await sh("rev-parse", "HEAD");

    const point = await safety.create("before-sync");

    expect(await sh("status", "--porcelain")).toBe(statusBefore);
    expect(await sh("rev-parse", "HEAD")).toBe(headBefore);
    expect(await sh("show", `${point.commit}:fees.csv`)).toBe("currency,fee\nEUR,1.6\n");
    expect(await sh("show", `${point.commit}:limits.json`)).toBe('{ "eur": 100 }\n');
    expect(point).toMatchObject({
      reason: "before-sync",
      branch: "feature/december-fees",
      head: headBefore.trim(),
    });
  });

  it("does not include ignored files", async () => {
    await write(".gitignore", "secret.env\n");
    await write("secret.env", "TOKEN=abc\n");

    const point = await safety.create("manual");

    const files = await sh("ls-tree", "-r", "--name-only", point.commit);
    expect(files.split("\n")).not.toContain("secret.env");
    expect(files.split("\n")).toContain(".gitignore");
  });

  it("is stored outside branches, so it is never pushed", async () => {
    const point = await safety.create("manual");

    expect(point.ref.startsWith(`${SAFETY_POINTS_NAMESPACE}/`)).toBe(true);
    await sh("push", "origin", "feature/december-fees");
    const remoteRefs = await sandbox.git(sandbox.remote, "for-each-ref", "--format=%(refname)");
    expect(remoteRefs).not.toContain("refs/folio");
  });

  it("lists safety points newest first and filtered by branch", async () => {
    await write("fees.csv", "currency,fee\nEUR,1.6\n");
    const first = await safety.create("before-sync");
    await write("fees.csv", "currency,fee\nEUR,1.7\n");
    const second = await safety.create("before-squash");
    await sh("switch", "main");
    await safety.create("before-switch-draft");

    const forDraft = await safety.list("feature/december-fees");
    expect(forDraft.map((p) => p.id)).toEqual([second.id, first.id]);
    expect(await safety.list()).toHaveLength(3);
  });

  it("reuses the latest safety point when nothing changed", async () => {
    const first = await safety.create("before-sync");
    const again = await safety.create("before-sync");

    expect(again.id).toBe(first.id);
    expect(await safety.list()).toHaveLength(1);
  });

  it("keeps at most maxPerBranch safety points per branch", async () => {
    safety = new SafetyPoints(git, { now: tick, maxPerBranch: 3 });
    for (let i = 0; i < 5; i++) {
      await write("fees.csv", `currency,fee\nEUR,${i}\n`);
      await safety.create("before-sync");
    }

    const points = await safety.list("feature/december-fees");
    expect(points).toHaveLength(3);
    const newest = await sh("show", `${points[0]!.commit}:fees.csv`);
    expect(newest).toBe("currency,fee\nEUR,4\n");
  });

  it("restores files and saved versions exactly, and can undo the restore", async () => {
    await write("fees.csv", "currency,fee\nEUR,1.6\n");
    await sh("commit", "-am", "Saved version 1");
    await write("fees.csv", "currency,fee\nEUR,1.7\n"); // unsaved edit
    await write("new.json", "{}\n"); // new file
    const point = await safety.create("before-sync");
    const headAtPoint = await sh("rev-parse", "HEAD");

    // The user then "breaks" things: more versions, deletions, new files.
    await write("fees.csv", "broken\n");
    await sh("commit", "-am", "Oops");
    await rm(join(dir, "new.json"));
    await write("other.csv", "a,b\n");
    await sh("add", "other.csv");
    await sh("commit", "-m", "Another oops");

    const undo = await safety.restore(point);

    expect(await sh("rev-parse", "HEAD")).toBe(headAtPoint);
    expect(await read("fees.csv")).toBe("currency,fee\nEUR,1.7\n");
    expect(await read("new.json")).toBe("{}\n");
    expect(existsSync(join(dir, "other.csv"))).toBe(false);
    // Unsaved edits are unsaved again, new files are new again.
    expect((await sh("status", "--porcelain")).split("\n").filter(Boolean).sort()).toEqual([
      " M fees.csv",
      "?? new.json",
    ]);

    // Undoing the restore brings back the "broken" state, nothing is lost.
    await safety.restore(undo);
    expect(await read("fees.csv")).toBe("broken\n");
    expect(await read("other.csv")).toBe("a,b\n");
    expect(await sh("rev-parse", "HEAD")).not.toBe(headAtPoint);
    // Restoring never deletes files git doesn't track, so new.json stays as a
    // new file instead of disappearing.
    expect(await sh("status", "--porcelain")).toBe("?? new.json\n");
  });

  it("restores files byte for byte with Windows line endings (core.autocrlf=true)", async () => {
    const windowsDir = await sandbox.clone("windows-user", { autocrlf: true });
    const windowsSafety = new SafetyPoints(new NodeGitRunner(windowsDir), { now: tick });
    const fees = join(windowsDir, "fees.csv");
    // git checks files out with CRLF for these users, and edits keep CRLF.
    expect(await readFile(fees, "utf8")).toBe("currency,fee\r\nEUR,1.5\r\n");
    await writeFile(fees, "currency,fee\r\nEUR,1.7\r\n");
    const point = await windowsSafety.create("before-sync");

    await writeFile(fees, "broken\r\n");
    await windowsSafety.restore(point);

    expect(await readFile(fees, "utf8")).toBe("currency,fee\r\nEUR,1.7\r\n");
  });

  it("keeps untracked files created after the safety point", async () => {
    const point = await safety.create("before-sync");
    await mkdir(join(dir, "drafts"));
    await write("drafts/notes.txt", "keep me\n");

    await safety.restore(point);

    expect(await read("drafts/notes.txt")).toBe("keep me\n");
  });

  it("refuses to restore a safety point from another branch", async () => {
    const point = await safety.create("manual");
    await sh("switch", "main");

    await expect(safety.restore(point)).rejects.toMatchObject({
      name: "SafetyPointError",
      code: "different-branch",
    });
  });

  it("refuses to restore in the middle of a rebase", async () => {
    const point = await safety.create("manual");
    const rui = await sandbox.clone("rui");
    await writeFile(join(rui, "fees.csv"), "currency,fee\nEUR,2.0\n");
    await sandbox.git(rui, "commit", "-am", "Rui changes EUR");
    await sandbox.git(rui, "push", "origin", "main");
    await write("fees.csv", "currency,fee\nEUR,1.6\n");
    await sh("commit", "-am", "Ana changes EUR");
    await sh("fetch", "origin");
    await git.run(["rebase", "origin/main"], { allowFailure: true });

    await expect(safety.restore(point)).rejects.toBeInstanceOf(SafetyPointError);
  });

  it("runs an operation after taking a safety point", async () => {
    await write("fees.csv", "currency,fee\nEUR,1.6\n");

    const result = await safety.guard("before-discard", async () => {
      await sh("checkout", "--", "fees.csv");
      return "discarded";
    });

    expect(result).toBe("discarded");
    const [point] = await safety.list();
    expect(await sh("show", `${point!.commit}:fees.csv`)).toBe("currency,fee\nEUR,1.6\n");
  });

  it("removes every safety point and leaves no temporary index behind", async () => {
    await write("fees.csv", "currency,fee\nEUR,1.6\n");
    await safety.create("manual");

    await safety.removeAll();

    expect(await safety.list()).toEqual([]);
    expect(await sh("for-each-ref", "refs/folio")).toBe("");
    const indexPath = (await sh("rev-parse", "--git-path", "folio-snapshot-index")).trim();
    const leftover = await readFile(join(dir, indexPath)).catch(() => Buffer.alloc(0));
    expect(leftover.byteLength).toBeLessThan(100);
  });

  it("works in a repository without any commits", async () => {
    await sandbox.git(sandbox.root, "init", "--initial-branch=main", "fresh");
    const freshDir = join(sandbox.root, "fresh");
    await writeFile(join(freshDir, "a.txt"), "hello\n");
    const fresh = new SafetyPoints(new NodeGitRunner(freshDir), { now: tick });

    const point = await fresh.create("manual");

    expect(point.head).toBeNull();
    expect(await sandbox.git(freshDir, "show", `${point.commit}:a.txt`)).toBe("hello\n");
  });
});
