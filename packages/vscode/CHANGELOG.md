# Changelog

All notable changes to Folio. Each release's section is also its GitHub release notes.

## [0.1.0] - Unreleased

First public preview. The whole flow works end to end on GitHub repositories:

- **Drafts**: start one from a title; the name follows your team's prefix (`feature/…` by default). Changes you made before creating it come along.
- **Versions**: save your changes with a description you write. Folio never invents one.
- **Get latest changes**: keeps your draft up to date with the published version. Folio checks GitHub every 5 minutes and never leaves your repository half-updated.
- **Conflict cards**: when your changes and a colleague's touch the same thing, you choose "Yours" or theirs, one value at a time.
  - **CSV** files are compared row by row and cell by cell.
  - **JSON** files are compared key by key, and lists of items with an id item by item.
  - Changes to different parts never clash. The file keeps its exact formatting.
  - Other files get a whole-file choice.
- **Safety points**: an invisible backup of all your work before every risky step.
- **Never stuck**: if an update is interrupted (by a crash or another tool), one click undoes it. Changes a reviewer adds to your draft on GitHub are brought in with "Get latest changes", so the pull request can always be updated.
- **Only your data**: lock files (like `~$fees.xlsx`), system files and files that look like passwords or keys (like `.env`) are never put in a version.
- **Safe with any file**: files Folio can't merge by structure, including CSVs saved in another encoding by Excel, get a whole-file choice and keep their exact bytes.
- **Pull requests**: create one from the panel, with optional reviewers and the option to combine your versions into one. Then follow the review status: waiting, approved, changes requested or published.
- **GitHub access**: works whether the repository was cloned over HTTPS or SSH, using the GitHub account you're signed in with in VS Code. You don't create tokens or install the `gh` CLI.
