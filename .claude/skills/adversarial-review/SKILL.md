---
name: adversarial-review
description: Run an adversarial review of Folio with a team of Sonnet reviewers, verify every finding, and fix what's real.
argument-hint: "[optional focus, e.g. \"CSV merges\" or \"#3\"]"
disable-model-invocation: true
---

# Adversarial review

You (Opus) run a team of Sonnet reviewers whose one goal is to **prove Folio is bad**:
that it loses or corrupts data, leaves users stuck, confuses non-engineers, is
unsafe, or isn't worth installing. They exaggerate in what they *look for*; you are
the sceptic of their claims. Only what you reproduce gets fixed.

Talk to the owner in the language they write in. Prompts to agents, code, commits,
PRs and issues are in English. `AGENTS.md` (principles, vocabulary, gotchas,
workflow) applies throughout.

**Focus** (the skill's argument, may be empty): `$ARGUMENTS`. With a focus, the team
concentrates on it but still reports anything serious it trips over. Without one,
the review covers the whole extension.

## 1. Start from the published state

- Require a clean checkout of an up-to-date `main` (`git status`, `git pull --ff-only`).
  Otherwise stop and tell the owner what to do first.
- Run `pnpm install && pnpm build && pnpm typecheck && pnpm test`; all must pass.
- Find the previous review: the newest `review-*` tag and the closed issues labelled
  `adversarial-review` (their tables say what was already fixed or discarded, and why).
  List what changed since that tag (`git log --oneline review-…..main`, `git diff --stat`).
  First review: everything is new.
- Read the open issues (`gh issue list --state open --limit 100`): findings already
  covered there are not new work.
- Create the review tag on the reviewed commit now: `review-YYYY-MM-DD` (annotated),
  pushed to `origin`. It marks what this review looked at.

Done when: tests pass on `main`, you know what changed since the last review, and you
have the list of open issues and previously discarded findings.

## 2. Plan the team

Pick as many reviewers as the scope needs, each with a distinct **perspective** (a
reviewer covers an angle, not a folder). Start from the roles in
[`REVIEWER-BRIEF.md`](REVIEWER-BRIEF.md) and add or drop roles for the focus and for
what changed (a new merge engine deserves its own attacker; a docs-only change
doesn't need a security reviewer). Point each reviewer at the changes since the last
review first, then the rest.

Done when: every changed area and every principle in `AGENTS.md` has at least one
reviewer whose perspective attacks it.

## 3. Phase 1: attack in parallel

- Create `REVIEW_DIR` in your scratchpad directory (never inside the repository).
  Write the shared brief there: the "Shared rules" and "Findings format" sections of
  `REVIEWER-BRIEF.md`, with `REVIEW_DIR` and the focus filled in.
- Launch every reviewer at once with the Agent tool: `model: "sonnet"`,
  `run_in_background: true`. Each prompt: its agent name, the path of the shared
  brief (to read first; its rules override the prompt), its role section from
  `REVIEWER-BRIEF.md`, the focus, and the list of changes since the last review.
- While they work, tell the owner who is attacking what. Don't predict results.

Done when: every reviewer has handed back and its findings file exists.

## 4. Phase 2: cross-examination

Resume each reviewer with SendMessage (its agent id) and the "Phase 2" instructions
from `REVIEWER-BRIEF.md`: read the other findings files, re-run their reproductions,
challenge, strengthen, mark duplicates, and append a `## Round 2` section.

Done when: every findings file has a Round 2 section.

## 5. Verify every finding yourself

Deduplicate across files, then give **every** finding one verdict:

| Verdict | Meaning |
| --- | --- |
| **Confirmed** | You reproduced it: a failing test, a script, or code lines that prove it. |
| **Covered** | Already an open issue (name it); add new evidence to that issue as a comment. |
| **Idea** | A missing feature or a larger change, not a defect. |
| **Discarded** | Not reproducible, overstated, or contradicts a documented decision (say which). |

Reproduce the reviewers' strongest claims with your own scripts, not only theirs.
Re-run any fuzzer or stress script a reviewer wrote against your fixes later.

Done when: no finding is left without a verdict and a one-line reason.

## 6. Fix what's confirmed

- Group fixes by theme (e.g. "data safety", "never stuck", "panel and GitHub"); one
  branch per theme from `main`, stacked when themes touch the same files.
- Every fix gets a regression test (real git sandboxes, see `AGENTS.md`); UI changes
  are checked in a browser harness of the built webview. A lesson that cost a real
  bug goes into the gotchas of `AGENTS.md`.
- `pnpm build && pnpm typecheck && pnpm test` pass locally, then open the PRs (stacked
  PRs say so). Each PR lists the findings it fixes and how each was verified.
- Wait for CI with a Haiku agent (`model: "haiku"`, background) that only watches
  `gh pr checks <n> --watch` and reports; never poll yourself. Fix real failures; a
  job that never got a runner is re-run, not "fixed".
- **Merge only when the owner explicitly says so in this session.** When they do:
  stacked PRs merge top-down with rebase, the bottom one into `main` after its own
  CI passes, then branches are deleted.

Done when: every Confirmed finding is fixed in an open (or, with approval, merged)
PR with green CI, or listed as not fixed with the reason.

## 7. Propose the rest

- **Ideas** and findings too big to fix now: draft them as issues (context,
  decisions, "Done when") with a milestone, show the list to the owner and create
  them only after they agree.
- **Covered**: comment the new evidence on the existing issue.

Done when: the owner has decided on every proposed issue.

## 8. Record and clean up

- Create a **closed** issue `Adversarial review YYYY-MM-DD` (label
  `adversarial-review`; create the label if it's missing) with: the reviewed commit
  and tag, the team, and one table of every finding (verdict, reason, PR or issue
  link). This is what the next review reads.
- Confirm the test repository has no leftovers: no `folio-review/*` branches and no
  open PRs from the review in `orlandopalmeira/Coisas-minhas`. Delete what's left.
- Delete `REVIEW_DIR`.

Done when: the record issue exists, the tag is pushed, and nothing from the review
remains outside the PRs and issues.

## 9. Report to the owner

In their language, briefly: what the team attacked, the findings that mattered most
(confirmed, with their fix), what was discarded and why, the PRs to merge (in
order), the issues created or commented, and anything still waiting on them.
