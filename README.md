# Folio

**Git without the scary parts.** Folio is a VS Code extension for people who edit
data files (JSON, CSV, YAML…) in GitHub repositories but aren't engineers. It
turns Git into something that feels like a shared drive with drafts:

| Git | What you see in Folio |
| --- | --- |
| branch | **Draft**, e.g. "December fees" |
| commit | **Save version** |
| rebase onto `main` | **Up to date ✓**, done for you |
| pull request + merge | **Create PR** → **Publish** |
| reflog / backups | **Version history** → **Restore** |

> Status: early preview. The whole v0.1 flow works: drafts, versions, safe sync
> with conflict cards, and pull requests. See the [roadmap](#roadmap).

## Principles

- **No scares.** No Git jargon, no half-finished rebases, no lost work. Every risky
  operation is preceded by an automatic safety point you can restore.
- **No surprises in your files.** Folio only writes to a file when you ask it to, and
  keeps its original formatting.
- **No footprint in the repository.** Folio never adds its own config files to your repo.
- **Conflicts that make sense.** Data files are merged by structure (JSON keys, CSV rows),
  so most "conflicts" never happen. The real ones are shown as a simple choice:
  *your value* or *theirs*.

## Roadmap

**Done**: drafts, versions, safe sync, safety points before every risky operation,
conflict cards, CSV and JSON merged by structure, pull requests with review status,
GitHub access over HTTPS and SSH through your VS Code sign-in.

**Next**: planned work lives in [GitHub milestones](https://github.com/orlandopalmeira/folio/milestones):
**v0.1.0** (first Marketplace release), **v0.2** (history and restore, seeing what
changed, review comments in the panel, cleanup, team branch conventions, publishing
from Folio, switching drafts) and **Later** (YAML, Excel). Each issue records the decisions already made and when it's done.

## Repository layout

```
packages/
  core/     Environment-agnostic logic: Git workflows, semantic merge. No VS Code dependency.
  vscode/   The VS Code extension: host code + React webview (Tailwind, shadcn-style components).
```

`core` talks to Git only through the `GitRunner` interface. `@folio/core/node`
provides an implementation that runs the real `git` CLI, so the same logic can
later power a CLI or a web app.

## Development

Requirements: Node 24 (see `.nvmrc`), Git, and pnpm via Corepack.

```bash
corepack enable
pnpm install
pnpm build
pnpm test
```

To try the extension, open this folder in VS Code and press **F5** ("Run Folio
extension"). A new VS Code window opens with Folio in the activity bar.

### Playground

To try Folio without a real repository, create a fake GitHub with your copy and a
colleague's:

```bash
pnpm demo setup                 # prints the folder to open in the F5 window
pnpm demo colleague             # a colleague changes the USD fee: Folio combines it with yours
pnpm demo colleague --conflict  # a colleague changes the same EUR fee you did
pnpm demo colleague --json      # a colleague changes daily.USD in limits.json: Folio combines it with your daily.EUR
pnpm demo colleague --json-conflict  # a colleague changes the same daily.EUR value you did
pnpm demo reset
```

## License

[MIT](LICENSE)
