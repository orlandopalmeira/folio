# Changelog

All notable changes to Folio. Each release's section is also its GitHub release notes.

## [0.1.1] - 2026-11-30

Fixes from Folio's first adversarial review. Every one of them was reproduced first.

### Your files are safer
- A file on your side and a folder with the same name on a colleague's side could lose one of them. Folio now stops, explains, and changes nothing.
- A CSV whose column names contain semicolons could end up with the same row twice when you and a colleague edited the same cell. Folio now asks you which value to keep.
- Cells beyond the last named column of a CSV were dropped. Such files now get a whole-file choice. Untouched cells keep their exact text, and a byte order mark you added (so Excel reads accents) is kept.
- Starting a new draft from another draft could bring that draft's versions along. Folio now asks you to save your changes first.
- When the published version isn't called `main` or `master`, Folio could save versions straight onto it. It now learns the right name from GitHub.
- If creating a pull request fails after combining your versions, they are put back as they were.

### Clearer messages
- A hidden `.DS_Store` or `.env` that a colleague published no longer blocks "Get latest changes" with a cryptic message. Folio names the file.
- A save stopped by a check in the repository no longer leaves files half-prepared.
- The panel no longer shows "An update was interrupted" while a normal update is running.
- You now see why a new draft may not have the latest published changes, and when an interrupted update was undone.
- "No access on GitHub" when your account can't open the repository, instead of "Offline".
- Being offline, or lacking write access, when sending is said plainly. Before, the message blamed your credentials or showed raw Git output.
- A folder that isn't linked to github.com says why it can't create pull requests.
- Shared or network folders that Git refuses to use get an explanation.

## [0.1.0] - 2026-11-30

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
