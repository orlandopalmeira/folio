import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CombineError, DraftError, Drafts, Publish, PublishError, Repository, Sync, SyncError } from "../src/index.js";
import { NodeGitRunner } from "../src/node/index.js";
import { Sandbox } from "./helpers/sandbox.js";

/** Findings of the adversarial review of 2026-11-30, each reproduced with real git. */
describe("adversarial review 2026-11-30", () => {
  let sandbox: Sandbox;
  let dir: string;
  let git: NodeGitRunner;
  let drafts: Drafts;

  beforeEach(async () => {
    sandbox = await Sandbox.create();
    dir = await sandbox.clone("ana");
    git = new NodeGitRunner(dir);
    drafts = new Drafts(git);
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  async function anaSaves(file: string, content: string, message = `Ana changes ${file}`) {
    await writeFile(join(dir, file), content);
    await drafts.saveVersion(message);
  }

  async function ritaPublishes(files: Record<string, string>) {
    const rita = await sandbox.clone(`rita-${Math.random()}`);
    for (const [file, content] of Object.entries(files)) {
      await mkdir(join(rita, file, ".."), { recursive: true });
      await writeFile(join(rita, file), content);
    }
    await sandbox.git(rita, "add", "--all");
    await sandbox.git(rita, "commit", "-m", "Rita publishes");
    await sandbox.git(rita, "push", "origin", "main");
  }

  const head = async () => (await sandbox.git(dir, "rev-parse", "HEAD")).trim();

  it("refuses a file/folder clash instead of a card that deletes one side's file", async () => {
    await drafts.create("Report");
    await anaSaves("report", "Ana's report\n");
    await ritaPublishes({ "report/jan.csv": "id,v\n1,2\n" });
    const before = await head();

    const error = await new Sync(git).sync().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CombineError);
    expect((error as CombineError).code).toBe("file-and-folder");
    expect((error as Error).message).toContain('"report"');
    // Nothing changed: the rebase really clashed and was undone.
    expect(await head()).toBe(before);
    expect(await readFile(join(dir, "report"), "utf8")).toBe("Ana's report\n");
    expect(await new Repository(git).isOperationInProgress()).toBe(false);
  });

  it("won't start a new draft on top of another draft's versions", async () => {
    await drafts.create("First");
    await anaSaves("fees.csv", "currency,fee\nEUR,1.6\n", "First draft change");
    await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.7\n");

    const error = await drafts.create("Second").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DraftError);
    expect((error as DraftError).code).toBe("unsaved-changes");
    expect(await new Repository(git).currentBranch()).toBe("first");
    expect(await readFile(join(dir, "fees.csv"), "utf8")).toBe("currency,fee\nEUR,1.7\n");
  });

  it("still starts a draft from the published version with clashing unsaved edits", async () => {
    await ritaPublishes({ "fees.csv": "currency,fee\nEUR,1.9\n" });
    await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.7\n");

    expect(await drafts.create("Mine")).toEqual({ branch: "mine", fromLatest: false });
    expect(await readFile(join(dir, "fees.csv"), "utf8")).toBe("currency,fee\nEUR,1.7\n");
  });

  it("names a left-out file (.DS_Store) that a sync would replace, and changes nothing", async () => {
    await drafts.create("Fees");
    await anaSaves("fees.csv", "currency,fee\nEUR,1.6\n");
    await writeFile(join(dir, ".DS_Store"), "Ana's");
    await ritaPublishes({ ".DS_Store": "Rita's", "notes.txt": "hi\n" });
    const before = await head();

    const error = await new Sync(git).sync().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).code).toBe("would-overwrite");
    expect((error as Error).message).toContain(".DS_Store");
    expect(await head()).toBe(before);
    expect(await readFile(join(dir, ".DS_Store"), "utf8")).toBe("Ana's");
  });

  it("leaves nothing staged when saving a version fails", async () => {
    await drafts.create("Fees");
    await mkdir(join(dir, ".git", "hooks"), { recursive: true });
    await writeFile(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(join(dir, "fees.csv"), "currency,fee\nEUR,1.6\n");
    await writeFile(join(dir, "new.csv"), "a\n");

    await expect(drafts.saveVersion("Blocked")).rejects.toThrow();

    expect(await sandbox.git(dir, "diff", "--cached", "--name-only")).toBe("");
  });

  it("learns a default branch other than main when origin/HEAD is missing", async () => {
    // A repository whose published branch is "develop", set up by hand (no origin/HEAD).
    const other = await Sandbox.create();
    try {
      const seed = await other.clone("seed-develop");
      await other.git(seed, "push", "origin", "main:develop");
      await other.git(other.remote, "symbolic-ref", "HEAD", "refs/heads/develop");
      await other.git(other.remote, "branch", "-D", "main");
      const ana = await other.clone("ana-develop");
      await other.git(ana, "remote", "set-head", "origin", "--delete");
      // Git 2.48+ would recreate origin/HEAD on fetch by itself; older git doesn't.
      await other.git(ana, "config", "remote.origin.followRemoteHEAD", "never");
      const anaGit = new NodeGitRunner(ana);
      expect(await new Repository(anaGit).defaultBranch()).toBeNull();

      expect(await new Sync(anaGit).fetch()).toBe(true);

      expect(await new Repository(anaGit).defaultBranch()).toBe("develop");
      await writeFile(join(ana, "fees.csv"), "currency,fee\nEUR,9\n");
      const error = await new Drafts(anaGit).saveVersion("Straight on develop").catch((e: unknown) => e);
      expect((error as DraftError).code).toBe("on-published-version");
    } finally {
      await other.dispose();
    }
  });

  describe("sending", () => {
    beforeEach(async () => {
      await drafts.create("Fix invoice 4030");
      await anaSaves("fees.csv", "currency,fee\nEUR,1.6\n", "First");
      await anaSaves("fees.csv", "currency,fee\nEUR,1.7\n", "Second");
    });

    async function rejectPushes(message: string) {
      await writeFile(join(sandbox.remote, "hooks", "pre-receive"), `#!/bin/sh\necho '${message}' >&2\nexit 1\n`, {
        mode: 0o755,
      });
    }

    it("doesn't take a 403 in the draft's name for a credentials problem", async () => {
      await rejectPushes("protected branch");
      const error = await new Publish(git).send().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PublishError);
      expect((error as PublishError).code).toBe("rejected");
    });

    it("puts the versions back when sending the combined version fails", async () => {
      await rejectPushes("no");
      const before = await head();
      const publish = new Publish(git);

      await expect(publish.combineAndSend()).rejects.toBeInstanceOf(PublishError);

      expect(await head()).toBe(before);
      expect((await publish.info())?.versions).toBe(2);
    });

    it("combines and sends in one step when sending works", async () => {
      const publish = new Publish(git);
      await publish.combineAndSend();
      expect((await publish.info())?.versions).toBe(1);
      expect((await sandbox.git(sandbox.remote, "rev-parse", "refs/heads/fix-invoice-4030")).trim()).toBe(await head());
    });

    it("says 'offline' when GitHub can't be reached", async () => {
      await sandbox.git(dir, "remote", "set-url", "origin", "https://folio-unreachable.invalid/example-org/data.git");
      const error = await new Publish(git).send().catch((e: unknown) => e);
      expect((error as PublishError).code).toBe("offline");
    });
  });
});
