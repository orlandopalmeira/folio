#!/usr/bin/env node
/**
 * A playground for trying Folio without touching a real repository or GitHub.
 *
 *   pnpm demo setup                 Create the playground (a fake GitHub + your copy)
 *   pnpm demo colleague             A colleague changes the USD fee (no clash for Folio)
 *   pnpm demo colleague --conflict  A colleague publishes a change to the EUR fee
 *   pnpm demo colleague --json      A colleague changes limits.json daily.USD (no clash for Folio)
 *   pnpm demo colleague --json-conflict  A colleague changes limits.json daily.EUR
 *   pnpm demo reset                 Delete the playground
 *
 * Everything lives in <system temp>/folio-demo (or FOLIO_DEMO_DIR).
 * Open <that folder>/you in the "Run Folio extension" window.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.env.FOLIO_DEMO_DIR ?? join(tmpdir(), "folio-demo");
const remote = join(root, "github.git");
const you = join(root, "you");
const colleague = join(root, "colleague");

const FEES = ["currency,fee", "EUR,1.5", "USD,1.2", "GBP,1.3", "BRL,2.5", ""].join("\n");
const LIMITS = `${JSON.stringify({ daily: { EUR: 10000, USD: 12000 }, monthly: { EUR: 200000 } }, null, 2)}\n`;

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function clone(dir, name, email) {
  git(root, "-c", "core.autocrlf=false", "clone", "--quiet", remote, dir);
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "config", "user.name", name);
  git(dir, "config", "user.email", email);
  git(dir, "config", "commit.gpgsign", "false");
}

function setup() {
  if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);

  const seed = join(root, "seed");
  clone(seed, "Finance Team", "finance@example.com");
  writeFileSync(join(seed, "fees.csv"), FEES);
  writeFileSync(join(seed, "limits.json"), LIMITS);
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "Initial fees and limits");
  git(seed, "push", "--quiet", "origin", "main");
  rmSync(seed, { recursive: true, force: true });

  clone(you, "You", "you@example.com");
  clone(colleague, "Rita (colleague)", "rita@example.com");

  console.log(`Playground ready.

Open this folder in the "Run Folio extension" window (F5):
  ${you}

Try:
  1. Create a draft, change the EUR fee in fees.csv (or daily.EUR in limits.json), save a version.
  2. pnpm demo colleague --conflict        (Rita changes the EUR fee too)
     pnpm demo colleague                   (Rita changes the USD fee: Folio combines both)
     pnpm demo colleague --json-conflict   (Rita changes daily.EUR too)
     pnpm demo colleague --json            (Rita changes daily.USD: Folio combines both)
  3. In Folio: "Get latest changes".`);
}

function colleaguePublishes(mode) {
  const conflict = mode === "conflict";
  if (!existsSync(colleague)) {
    console.error("No playground yet. Run: pnpm demo setup");
    process.exit(1);
  }
  git(colleague, "pull", "--quiet", "--rebase", "origin", "main");
  const stamp = new Date().toISOString().slice(11, 19);
  let summary;
  if (mode === "json" || mode === "json-conflict") {
    // daily.USD is the line right after daily.EUR: git calls it a clash,
    // Folio compares keys and combines both changes.
    const key = mode === "json" ? "USD" : "EUR";
    const file = join(colleague, "limits.json");
    const limits = JSON.parse(readFileSync(file, "utf8"));
    let value;
    do value = Math.round(5 + Math.random() * 20) * 1000;
    while (value === limits.daily[key]);
    limits.daily[key] = value;
    writeFileSync(file, `${JSON.stringify(limits, null, 2)}\n`);
    summary = `the daily ${key} limit is now ${value}`;
  } else if (conflict) {
    const value = (1 + Math.random() * 2).toFixed(2);
    const file = join(colleague, "fees.csv");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^EUR,.*$/m, `EUR,${value}`));
    summary = `the EUR fee is now ${value}`;
  } else {
    // The next row: git sees neighbouring lines and calls it a conflict;
    // Folio compares rows and combines both changes.
    const value = (1 + Math.random() * 2).toFixed(2);
    const file = join(colleague, "fees.csv");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^USD,.*$/m, `USD,${value}`));
    summary = `the USD fee is now ${value}`;
  }
  git(colleague, "commit", "--quiet", "-am", `Rita: ${summary} (${stamp})`);
  git(colleague, "push", "--quiet", "origin", "main");
  console.log(
    `Rita published: ${summary}.${conflict || mode === "json-conflict" ? " This clashes if you changed EUR too." : ""}\n` +
      `Folio checks every 5 minutes; press the refresh button in the panel to see it now.`,
  );
}

const [command, flag] = process.argv.slice(2);
switch (command) {
  case "setup":
    setup();
    break;
  case "colleague":
    colleaguePublishes(flag === "--conflict" ? "conflict" : flag === "--json" ? "json" : flag === "--json-conflict" ? "json-conflict" : "csv");
    break;
  case "reset":
    rmSync(root, { recursive: true, force: true });
    console.log(`Removed ${root}`);
    break;
  default:
    console.log("Usage: pnpm demo <setup | colleague [--conflict | --json | --json-conflict] | reset>");
    process.exit(command ? 1 : 0);
}
