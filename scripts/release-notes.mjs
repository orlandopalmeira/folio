#!/usr/bin/env node
/**
 * Prints the CHANGELOG section for one version, used as the GitHub release
 * notes: `node scripts/release-notes.mjs 0.1.0`.
 *
 * Sections look like `## [0.1.0] - 2026-12-01` or `## 0.1.0`; the section runs
 * until the next `## ` heading. Exits with an error if there's no section, so a
 * release can't go out without notes.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const version = process.argv[2];
if (!version) {
  console.error("Usage: node scripts/release-notes.mjs <version>");
  process.exit(2);
}

const changelog = readFileSync(
  fileURLToPath(new URL("../packages/vscode/CHANGELOG.md", import.meta.url)),
  "utf8",
);
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const heading = new RegExp(`^## \\[?v?${escaped}\\]?(\\s|$)`);

const lines = changelog.split(/\r?\n/);
const start = lines.findIndex((line) => heading.test(line));
if (start === -1) {
  console.error(`packages/vscode/CHANGELOG.md has no section for ${version}.`);
  process.exit(1);
}
const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
const notes = lines.slice(start + 1, end === -1 ? undefined : end).join("\n").trim();
if (notes.length === 0) {
  console.error(`The CHANGELOG section for ${version} is empty.`);
  process.exit(1);
}
console.log(notes);
