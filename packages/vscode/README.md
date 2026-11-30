# Folio

**Git without the scary parts.** Folio is for people who edit data files (CSV, JSON
and others) in GitHub repositories but aren't engineers: finance, operations,
content teams. It turns Git into something that feels like a shared drive with
drafts. No commands, no jargon, no half-finished operations.

> **Preview.** The whole flow works on GitHub repositories. Feedback is very welcome
> on [GitHub](https://github.com/orlandopalmeira/folio/issues).

## How it works

Open a folder cloned from GitHub and click the Folio icon in the activity bar.

**1. Start a draft and save versions.** A draft is your own copy of the data to
change in peace. Name it ("December fees") and Folio follows your team's naming
convention. Each time you're happy with your changes, save a version with a few
words about what changed.

![Saving a version of a draft](images/save-version.png)

**2. Get the latest changes, without surprises.** Folio checks GitHub every few
minutes and tells you when colleagues published changes; one click brings them
into your draft. It compares CSV files row by row and
JSON files key by key, so your change to the EUR fee and a colleague's change to the
USD fee simply combine. Only when you both changed the *same* value does Folio ask,
one value at a time: yours or theirs. Nothing changes until you press Finish, and
your file keeps its exact formatting.

![Choosing between your value and a colleague's](images/conflict-cards.png)

**3. Ask for a review.** Create the pull request from the panel: the title and
description come from what you wrote, reviewers are optional, and several small
versions can be combined into one. Then follow the review right there: waiting,
approved, changes requested or published.

![Following the review of a pull request](images/pull-request.png)

## Safe by design

- **Safety points.** Before every risky step, Folio takes an invisible backup of all
  your work, including changes you haven't saved as a version yet.
- **Never half-done.** An update either finishes completely or leaves everything as
  it was. Cancelling is always safe, and if another tool or a crash leaves an update
  half-done, Folio offers to undo it.
- **Only your data.** Lock files (like `~$fees.xlsx`), system files and files that
  look like passwords or keys (like `.env`) are never put in a version.
- **Your words.** Folio never writes a description for you.
- **No clutter in the repository.** Folio adds no files or settings to your project.
  It needs the folder to be trusted (VS Code asks the first time you open it).

## Requirements

- A folder cloned from a **GitHub** repository (HTTPS or SSH both work).
- **Git 2.38 or newer** installed.
- Signing in to GitHub in VS Code (Folio asks the first time it needs it). There are
  no tokens to create and no extra tools to install.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `folio.branchPrefix` | `feature/` | Added to the start of every new draft's name, to follow your team's convention. |

## Known limitations

- GitHub only for now.
- CSV and JSON files are combined value by value when they're saved as UTF-8 text.
  Other files (YAML, Excel, images, or CSVs saved in another encoding, as some
  Excel exports are) get a whole-file choice when both sides changed them, so
  their bytes are never re-encoded.
- A CSV file needs a column that identifies each row (like `id` or `currency`) to be
  combined row by row. Otherwise it gets a whole-file choice too.
- JSON with comments, numbers beyond 15–16 significant digits, or lists without an
  id field are handled safely but less finely.

- Not in the panel yet: browsing your versions or restoring a safety point, seeing
  what changed before choosing a value, and switching between drafts. Safety
  points are kept, so nothing is lost meanwhile.

See the [roadmap](https://github.com/orlandopalmeira/folio/milestones) for what's next.

## Try it without a real repository

The [source repository](https://github.com/orlandopalmeira/folio) includes a
playground: a fake GitHub on your machine with a colleague, Rita, who can publish
changes that clash with yours or not. See "Playground" in its README.

## License

[MIT](LICENSE)
