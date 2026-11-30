import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Drafts, Publish, PublishError, SafetyPoints } from "../src/index.js";
import { NodeGitRunner } from "../src/node/index.js";
import { Sandbox } from "./helpers/sandbox.js";

describe("Publish", () => {
  let sandbox: Sandbox;
  let dir: string;
  let drafts: Drafts;
  let publish: Publish;
  let safety: SafetyPoints;

  beforeEach(async () => {
    sandbox = await Sandbox.create();
    dir = await sandbox.clone("ana");
    const git = new NodeGitRunner(dir);
    drafts = new Drafts(git);
    safety = new SafetyPoints(git);
    publish = new Publish(git, safety);
    await drafts.create("December fees", { prefix: "feature/" });
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  async function save(file: string, content: string, message: string) {
    await writeFile(join(dir, file), content);
    await drafts.saveVersion(message);
  }

  const remoteHead = async (branch: string) =>
    (await sandbox.git(sandbox.remote, "rev-parse", `refs/heads/${branch}`)).trim();
  const localHead = async () => (await sandbox.git(dir, "rev-parse", "HEAD")).trim();

  it("knows how many versions there are and how many were sent", async () => {
    expect(await publish.info()).toEqual({
      branch: "feature/december-fees",
      published: "main",
      versions: 0,
      unsent: 0,
      sent: false,
    });
    await save("fees.csv", "currency,fee\nEUR,1.6\n", "EUR fee");
    await save("limits.json", "{}\n", "Limits");
    expect(await publish.info()).toMatchObject({ versions: 2, unsent: 2, sent: false });

    await publish.send();
    expect(await publish.info()).toMatchObject({ versions: 2, unsent: 0, sent: true });
    expect(await remoteHead("feature/december-fees")).toBe(await localHead());
  });

  it("refuses to send a draft without versions", async () => {
    await expect(publish.send()).rejects.toMatchObject({ code: "no-versions" });
  });

  it("suggests the pull request text from the user's own messages", async () => {
    await save("fees.csv", "currency,fee\nEUR,1.6\n", "December fees\n\nApproved by Rita");
    expect(await publish.suggestedText()).toEqual({ title: "December fees", body: "Approved by Rita" });

    await save("limits.json", "{}\n", "New limits");
    expect(await publish.suggestedText()).toEqual({
      title: "December fees",
      body: "- December fees\n  \n  Approved by Rita\n- New limits",
    });
  });

  it("combines versions into one, keeping every message, after a safety point", async () => {
    await save("fees.csv", "currency,fee\nEUR,1.6\n", "EUR fee");
    await save("limits.json", "{}\n", "Limits");
    const tree = (await sandbox.git(dir, "rev-parse", "HEAD^{tree}")).trim();
    const before = await localHead();

    await publish.combineVersions();

    expect(await publish.info()).toMatchObject({ versions: 1 });
    expect((await sandbox.git(dir, "rev-parse", "HEAD^{tree}")).trim()).toBe(tree);
    expect(await sandbox.git(dir, "log", "-1", "--format=%B")).toBe("EUR fee\n\nLimits\n\n");
    const [point] = await safety.list("feature/december-fees");
    expect(point).toMatchObject({ reason: "before-squash", head: before });
  });

  it("replaces the versions on GitHub after they were combined", async () => {
    await save("fees.csv", "currency,fee\nEUR,1.6\n", "EUR fee");
    await save("limits.json", "{}\n", "Limits");
    await publish.send();

    await publish.combineVersions();
    await publish.send();

    expect(await remoteHead("feature/december-fees")).toBe(await localHead());
    expect(await publish.info()).toMatchObject({ unsent: 0 });
  });

  it("never overwrites changes someone else sent to the same draft", async () => {
    await save("fees.csv", "currency,fee\nEUR,1.6\n", "EUR fee");
    await publish.send();

    const rita = await sandbox.clone("rita");
    await sandbox.git(rita, "switch", "feature/december-fees");
    await writeFile(join(rita, "notes.txt"), "Rita was here\n");
    await sandbox.git(rita, "add", "notes.txt");
    await sandbox.git(rita, "commit", "-m", "Rita's note");
    await sandbox.git(rita, "push", "origin", "feature/december-fees");
    const ritas = await remoteHead("feature/december-fees");

    // Folio fetches in the background, which would fool a plain --force-with-lease.
    await sandbox.git(dir, "fetch", "origin");
    await save("limits.json", "{}\n", "Limits");

    const error = await publish.send().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PublishError);
    expect((error as PublishError).code).toBe("changed-on-github");
    expect(await remoteHead("feature/december-fees")).toBe(ritas);
  });

  it("keeps the suggested title short, with the full first line in the description", async () => {
    const long = `December fees ${"and more detail ".repeat(30)}`.trim();
    await save("fees.csv", "currency,fee\nEUR,1.6\n", long);
    const text = await publish.suggestedText();
    expect(text.title.length).toBeLessThanOrEqual(101);
    expect(text.title.endsWith("…")).toBe(true);
    expect(text.body).toBe(long);
  });
});
