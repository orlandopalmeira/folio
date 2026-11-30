# AGENTS.md

Folio is a VS Code extension that lets **non-engineers** (e.g. finance teams editing
JSON/CSV/YAML data files in GitHub repositories) work with Git without learning Git.
It feels like a shared drive with drafts. Every change you make is judged by one
question: would a finance person, who has never heard of a rebase, stay calm and
in control?

`README.md` holds the user-facing pitch.

## What to work on next

The roadmap lives in **GitHub issues grouped by milestone** (`v0.1.0`, then `v0.2`,
then `Later`): `gh issue list --milestone <name>`, `gh issue view <n>`. Each issue
records the decisions already taken and a "Done when" checklist; treat those as
the spec and raise anything that contradicts them with the owner. When asked for
"the next thing", take the open issues of the earliest open milestone. The PR that
implements an issue says `Closes #<n>`. New ideas or follow-ups found while
working are proposed to the owner as new issues for the right milestone.

## Vocabulary

The UI never shows Git words. Use these terms in UI text, docs and code names
for user-facing concepts:

| Folio | Git underneath |
| --- | --- |
| **draft** | a branch (name generated from a title, with the team's prefix, e.g. `feature/`) |
| **version** / Save version | a commit, always with the user's own message |
| **published version** | the remote's default branch (`origin/main`) |
| **sync** / Get latest changes | rebase of the draft onto the published version |
| **combine** | merging both sides when the rebase clashes; the draft's versions become one commit on top |
| **conflict card** | one question for the user: "Yours" or "<colleague>'s" for a cell, row, JSON value or whole file |
| **safety point** | an invisible snapshot of the whole working tree under `refs/folio/safety-points/*` |
| **send** / Create pull request | push + GitHub PR |

## Principles (the decision filter)

- **No scares.** Plain language, no jargon, no alarming red for things that aren't
  failures (a clash is a warning, not an error). Cancel is always safe.
- **No surprises in the user's files.** Folio writes a file only when the user asks,
  and keeps its formatting byte for byte: indentation, key/column order, number
  spelling (`1.50`), line endings, final newline, BOM.
- **Never leave Git half-done.** Every operation finishes completely or changes
  nothing. A sync that clashes aborts the rebase and returns a plan; files change
  only when the user presses Finish.
- **Safety point before anything risky** (sync, combine, squash, restore, discard,
  switching drafts). Restoring never deletes untracked files.
- **The user's words only.** Commit messages and PR titles/descriptions come from
  what the user typed; Folio never generates them. Combining versions concatenates
  their messages, oldest first.
- **No footprint in the repository.** Folio never commits its own files, and its
  local data (safety points) stays out of what gets pushed. Credentials and one-off
  git settings travel through environment variables
  (`GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`), never into config files.
- **When in doubt, ask the user rather than guess.** A structural merge that can't be
  done safely returns `unsupported`, which falls back to a whole-file "Yours or
  theirs" card. A wrong file is the worst possible outcome.

## Architecture

pnpm monorepo, TypeScript (strict, `noUncheckedIndexedAccess`,
`exactOptionalPropertyTypes`), Node 24.

- **`packages/core`** (`@folio/core`): all Git workflows and merge logic, independent
  of any runtime. Its only boundary is the `GitRunner` interface
  (`src/git/GitRunner.ts`); `@folio/core/node` provides `NodeGitRunner`. Code outside
  `src/node/` uses no `node:` imports, because the core is also bundled into the
  browser webview and may later power a CLI or web app.
  - `git/Repository`: read-only state (branch, changed files, operation in progress).
  - `safety/SafetyPoints`: snapshots via a temporary index and `commit-tree`.
  - `drafts/`: `Drafts` (create, saveVersion), `Sync` (fetch, status, rebase),
    `Combine` (plan + finish when the rebase clashes), `Publish` (push, combine
    versions, PR text), `branchName`.
  - `merge/`: `csv.ts` (rows by key column, then cells) and `json.ts` (keys,
    identity arrays). Both start from the published text and edit only what must
    change, then verify the result parses to the intended merge.
  - `github/`: `GitHub` (REST over `fetch`, injectable for tests) and `auth.ts`
    (`SignedInGitRunner`).
- **`packages/vscode`**: the extension.
  - Host (`src/extension/`), bundled by esbuild to `dist/extension.cjs`.
    `FolioViewProvider` reads state and runs operations; `GitHubAccess` uses the
    GitHub account already signed in to VS Code (no tokens, no `gh` CLI).
  - Webview (`src/webview/`): React 19 + Tailwind v4 via Vite, shadcn-style
    components whose design tokens map to `--vscode-*` theme variables
    (`styles.css`), so it looks native in every theme.
  - `src/shared/messages.ts` is the typed host ↔ webview contract; both sides
    import it, so a mismatch is a compile error.
- **`scripts/demo.mjs`**: a playground with a fake GitHub (bare repo), "you" and a
  colleague ("Rita") who publishes clashing or non-clashing changes on demand.

## Gotchas (each one has bitten us)

- **Git runs in the C locale** (`LC_ALL=C` in `NodeGitRunner`): the core parses some
  human-readable git output. Never infer a rebase from `REBASE_HEAD` (git leaves it
  behind after `rebase --continue`); use `Repository.isOperationInProgress`.
- **Every network git command** (`fetch`, `push`, …) must go through
  `SignedInGitRunner`. HTTPS remotes get the VS Code token as an auth header via the
  environment. SSH remotes try the user's keys first, then retry over HTTPS with the
  token (only when the key is refused, not when the network fails). Tokens never
  appear in argv or config files. Network commands have a time limit
  (`NETWORK_TIMEOUT_MS`); a stalled connection must never hang the panel.
- **File contents are bytes.** Read blobs with `binary: true` and decode strictly
  (`decodeUtf8` in `Combine.ts`); only valid UTF-8 text is merged by structure.
  Decoding an Excel "CSV" (Windows-1252) as UTF-8 silently corrupted every accent.
- **Paths are literal.** Pass `--literal-pathspecs` (or `:(literal)`) whenever a
  user's file name reaches git as a pathspec: a file named `:notes.txt` was read as
  pathspec magic and deleted.
- **One operation at a time.** The host queues every git operation
  (`FolioViewProvider.exclusive`) and shares a running background fetch; git runs
  with `GIT_OPTIONAL_LOCKS=0`. Parallel operations failed on `index.lock` or on the
  shared safety point index, and overlapping fetches looked like "offline".
- **A failed rebase isn't always a clash.** Only unmerged files make a conflict plan;
  a lock or a hook failure is undone and reported as such (`SyncError` `busy`/`failed`).
- **Work from the repository's top folder** (`git rev-parse --show-toplevel`): the
  user may open a sub-folder, and git paths are relative to the top.
- **Never replace what git considers expendable**: files hidden by `.gitignore` are
  overwritten silently by rebase/reset and aren't in safety points, and files Folio
  leaves out (`.DS_Store`, `.env`) make the whole rebase fail, so sync and combine
  check `Repository.untrackedFilesReplacedBy` first.
- **`merge-tree` invents paths**: a file on one side and a folder of the same name on
  the other comes back as `report~<sha>`, a name no side has. A card about it deleted
  one side's file; `Combine` refuses such clashes instead.
- **Classify git failures by stderr only**: `push --porcelain` prints the draft's name
  on stdout, and "Fix invoice 4030" once matched `403` as a credentials problem.
- **New lock, system and likely-secret files** (`~$x.xlsx`, `.DS_Store`, `.env`,
  keys) are left out of versions (`isSkippedFile`); keep that list conservative.
- **Pushing** uses `--force-with-lease --force-if-includes`: Folio fetches in the
  background, which alone would make `--force-with-lease` overwrite a colleague's
  push.
- **Bundling**: the installed extension has no `node_modules`. Dependencies must be
  fully bundleable (esbuild uses `--main-fields=module,main`, because UMD builds with
  dynamic `require` break at activation). `packages/vscode` `pnpm test` is a smoke
  test that loads the bundle the way VS Code does; keep it passing.
- **Windows**: GitHub's Windows runners set `core.autocrlf=true` globally. The test
  sandbox pins `core.autocrlf` per clone; byte-level assertions depend on it. A
  closed stdin pipe surfaces as `EPIPE` on Unix and `EOF` on Windows.
- **TypeScript 7** rejects `baseUrl`; path aliases are relative (`"@/*": ["./src/webview/*"]`).
- Folio needs git ≥ 2.38 (`merge-tree --write-tree`).

## Working in this repo

pnpm comes from Corepack (`corepack enable`, version pinned in `package.json`).

```bash
pnpm install
pnpm build && pnpm typecheck && pnpm test   # all three must pass before a PR
pnpm demo setup                              # playground; see README "Playground"
```

- Try the extension with **F5** in VS Code ("Run Folio extension" opens an
  Extension Development Host). `pnpm --filter folio-git package` builds the `.vsix`.
- **Tests** run against real git repositories: `packages/core/test/helpers/sandbox.ts`
  creates a bare remote plus clones per test (Ana is the user, Rita the colleague).
  Behaviour gets a test with real git, not mocks; for anything a sync touches, assert
  that the scenario really produced a git conflict.
  Merge engines get exact-text assertions for formatting.
  `jsonMerge.fuzz.test.ts` is a seeded differential fuzzer; replay a failure with
  `FUZZ_START=<seed> FUZZ_CASES=1`.
- **UI changes**: check the webview renders (a static page that loads
  `dist/webview/index.js` with a stubbed `acquireVsCodeApi` and posted `state`
  messages works well) and describe what the user will see.
- **CI** runs build, typecheck and tests on Ubuntu, Windows and macOS for every PR.

## Workflow

- Adversarial reviews: the owner runs `/adversarial-review [focus]`
  (`.claude/skills/adversarial-review/`). On `main` it reviews what's published and
  is recorded as a closed `adversarial-review` issue and a `review-YYYY-MM-DD` tag;
  on another branch it reviews that work in progress, with fixes in a PR targeting
  the branch and the record as a comment on the branch's PR.
- One branch and one pull request per change, against `main`. The owner reviews
  and merges; agents never merge. When a change depends on an unmerged one, stack
  the PR on that branch and say so in the description.
- Commit messages explain *why*, in plain prose; the PR description lists what
  changed, how it was verified, and what was not tested.
- Code comments explain *why* (a constraint, a past bug, a user-facing reason),
  in one or two lines.
- **No real company or organisation names anywhere** (code, tests, docs, issues,
  commit messages): example data uses `example-org`, people are Ana and Rita.
  Commits use the owner's GitHub noreply address, never a personal email.
- Release: the extension is published to the VS Code Marketplace as a Preview,
  publisher `orlandopalmeira`, MIT licensed; the project is open source. Marketplace
  names and display names must be unique across all extensions ("folio" and "Folio"
  are taken), so the extension is `orlandopalmeira.folio-git`, displayed as "Folio:
  Git Without the Scary Parts". To release,
  bump `packages/vscode/package.json` `version`, add its section to
  `packages/vscode/CHANGELOG.md`, merge, then the owner pushes the tag `v<version>`:
  `.github/workflows/release.yml` tests, packages and creates the GitHub release
  with the `.vsix`. Azure DevOps no longer issues the `VSCE_PAT` the publish step
  expects, so until #13 (Entra ID publishing) the owner uploads that `.vsix` at
  https://marketplace.visualstudio.com/manage.
