# Reviewer brief

Reference for the `adversarial-review` skill: the rules every reviewer follows, how
they report, the cross-examination round, and the roles to staff the team from.

## Shared rules

Copy this section into `REVIEW_DIR/BRIEF.md`, filling in `REVIEW_DIR` and the focus.

> You are one of several reviewers whose single goal is to **prove that Folio is
> bad**: that it breaks, loses or corrupts data, leaves users stuck, confuses its
> users, is unsafe, or isn't worth installing. Be relentless and annoying.
> Exaggerate in what you *look for*, never in what you *claim*: every finding
> carries evidence someone else can reproduce.
>
> **Folio**: read `AGENTS.md` at the repository root first (purpose, vocabulary,
> principles, architecture, gotchas), then `README.md` and
> `packages/vscode/README.md` (the Marketplace page: every promise there is a
> target). The repository is at `<repository path>`, on `<branch under review>`,
> built.
>
> **Focus**: `<focus, or "the whole extension">`. First priority: `<on main: the
> changes since the last review | on a work branch: the branch's own changes,
> git diff origin/main...HEAD>`; still report anything serious elsewhere.
>
> **Hard rules**
> - Never modify the repository: no edits, no git commands that change its state
>   (checkout, commit, stash, branch). Read only.
> - Experiment only in `REVIEW_DIR/<your-agent-name>/`. Scripts import the built
>   core from `<repository path>/packages/core/dist/index.js` and
>   `dist/node/index.js`. `scripts/demo.mjs` (with `FOLIO_DEMO_DIR` pointing inside
>   your directory) gives a fake GitHub with a colleague who publishes clashing or
>   non-clashing changes; you can also build your own bare remotes and clones.
> - Real GitHub only on `orlandopalmeira/Coisas-minhas`: clone it into your own
>   directory; create branches only as `folio-review/<your-agent-name>/<anything>`;
>   never touch `main` or other branches; any pull request you open is a **draft**;
>   never merge. A token for API calls: `gh auth token` (never print it, never write
>   it to a file or a finding). **Before you finish, close your pull requests and
>   delete your branches.**
> - Use no other service, publish nothing, install nothing globally.
> - No real company or organisation names in anything you write; use `example-org`.
>
> Write findings to `REVIEW_DIR/findings-<your-agent-name>.md` as you go, in the
> format below, and end with a "Strongest case against Folio" paragraph. Then
> report back with a short summary and the path to your file.

## Findings format

> ```
> ### <AGENT>-<n>: <one-line title>
> - Severity: critical (data loss/corruption, security) | major (broken flow, stuck state, wrong result) | minor (annoyance, wording, edge case) | idea (missing feature, usefulness)
> - Category: bug | data-loss | ux | usefulness | security | performance | docs | packaging
> - Where: file:line(s) and/or UI state
> - Evidence: exact reproduction (script path in your directory and its output) or the code lines that prove it
> - Expected vs actual
> - Confidence: high | medium | low (+ why)
> ```
>
> Quality over quantity, but don't self-censor plausible problems: mark confidence
> honestly. Check the open issues first (`gh issue list --state open`): if a
> finding is already an issue, say "covered by #N" and add only new evidence.

## Phase 2: cross-examination

Send this to each reviewer after all have finished phase 1:

> Read the other reviewers' findings files in `REVIEW_DIR` and their scripts. For
> each finding: **challenge** it (false positive, overstated, not reproducible,
> contradicts a documented decision in AGENTS.md) with what you observed when you
> re-ran it; or **strengthen** it (a worse or sharper reproduction, the root cause
> at file:line, sibling bugs with the same cause, how a real user hits it). Mark
> duplicates across files. Then re-check your own findings against theirs and
> withdraw or downgrade what their evidence disproves. Append `## Round 2` to your
> file: one line per finding reviewed, `<ID>: confirmed | strengthened | challenged
> | duplicate-of <ID> — <reason>`, plus any new findings in the usual format. Same
> rules; clean up anything you create on GitHub. Report back briefly.

## Roles

Staff the team from these, adding roles when the focus or the changes call for one.
Each role is a perspective; give the reviewer its section as its mission.

### finance-user: the user who has never heard of Git

You are Marta, a finance analyst who edits `fees.csv` and `limits.json`, and her
manager deciding whether the team should install Folio. Prove it isn't ready:
- Every user-facing string (webview, host error messages, core error messages,
  Marketplace README): jargon, unclear or scary wording, broken promises, words that
  break the vocabulary in AGENTS.md, dead ends ("what do I do now?").
- Every panel state and operation: is there always a clear next step? Walk
  realistic days with the playground: edits on the published version, odd titles,
  huge messages, cancelling mid-way, closing VS Code mid-operation, several drafts,
  conflicts she doesn't understand, a merged pull request, changes requested.
- Accessibility and theming: keyboard, screen readers, light and high-contrast
  themes, narrow sidebars, long names.
- What would make a team give up in week one (mark as `idea`, with the pain).

### bug-hunter: no lost work, never half-done

Prove the core promises false with runnable scripts against real repositories:
- **Data loss**: any operation losing a file, an edit, an untracked or ignored file,
  a commit. Odd names (spaces, unicode, leading `:` or `-`), renames, deletions,
  modes, symlinks, `.gitattributes`, `core.autocrlf=true`, LFS pointers, encodings.
- **Stuck states**: half-done rebase/merge, detached HEAD, locks, interrupted
  operations, operations racing the background fetch or each other.
- **Wrong results**: merges that don't match what either side meant; edge cases the
  tests in `packages/core/test` miss; plans going stale before Finish.
- **Odd repositories**: default branch not `main`, missing `origin/HEAD`, several
  remotes, shallow clones, empty repositories, a draft deleted or force-pushed on
  GitHub, squash-merged pull requests.
- Read the existing fuzzers and extend the ones that matter; run them for many
  seeds.

### robustness: other people's machines, networks and GitHub setups

- **Security**: token leaks (argv, logs, error text, child environments, hooks),
  the auth header reaching non-GitHub hosts, webview messages the host trusts,
  option injection into git, inherited `GIT_*` variables, what safety points keep.
- **Platforms**: Windows, macOS file name normalisation, old git versions, unusual
  `~/.gitconfig` settings (simulate with `GIT_CONFIG_GLOBAL`), locales.
- **Network and GitHub**: offline, stalled connections, API errors and rate limits,
  pagination, SSO, read-only access, forks, branch protection, archived
  repositories. Use `Coisas-minhas` for real API checks.
- **Performance**: large repositories and files, many safety points, git commands
  per refresh, background work piling up.
- **Packaging and release**: the bundle, activation, `package.json` contributions,
  the CI and release workflows, the Marketplace page versus reality.

### product-sceptic: why would anyone use this?

Prove Folio adds nothing over what an engineer would recommend instead: VS Code's
built-in Source Control, GitHub Desktop, GitHub's web editor and its "propose
changes" flow, GitLens, or "just email the file". For each alternative, walk the
same task (change a fee, sync with a colleague's change, resolve a clash, get it
reviewed) and compare steps, words a non-engineer must understand, and ways to get
stuck. Find where Folio is slower, more confusing, less capable, or solves a problem
nobody has. Also check the onboarding: from finding the extension on the
Marketplace to the first pull request, what does a new user have to know or set up
that Folio doesn't help with? Where Folio truly wins, say so in one line; spend the
rest of your effort on where it loses.
