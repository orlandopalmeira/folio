import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { buildBranchName, slugify } from "@folio/core";
import type { CombinePlan, Conflict, Side } from "@folio/core";
import type { FolioState, HostToWebview, Operation, PullRequestForm } from "../shared/messages";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input, Textarea } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { vscode } from "@/lib/vscode";

type ReadyState = Extract<FolioState, { kind: "ready" }>;

/** The outcome of the last operation, so the form that started it can react. */
type OperationResult = Extract<HostToWebview, { type: "operation-result" }> & { id: number };

export function App() {
  const [state, setState] = useState<FolioState>({ kind: "loading" });
  const [result, setResult] = useState<OperationResult | null>(null);
  const [plan, setPlan] = useState<CombinePlan | null>(null);
  const [prForm, setPrForm] = useState<PullRequestForm | null>(null);

  useEffect(() => {
    let id = 0;
    const onMessage = (event: MessageEvent<HostToWebview>) => {
      const message = event.data;
      if (message.type === "state") setState(message.state);
      if (message.type === "operation-result") setResult({ ...message, id: ++id });
      if (message.type === "combine-plan") setPlan(message.plan);
      if (message.type === "pr-form") setPrForm(message.form);
    };
    window.addEventListener("message", onMessage);
    vscode.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <main className="flex flex-col gap-3 p-3">
      <StateView
        state={state}
        result={result}
        plan={plan}
        prForm={prForm}
        closePrForm={() => setPrForm(null)}
      />
    </main>
  );
}

interface ViewProps {
  result: OperationResult | null;
  plan: CombinePlan | null;
  prForm: PullRequestForm | null;
  closePrForm: () => void;
}

function StateView({ state, ...props }: ViewProps & { state: FolioState }) {
  switch (state.kind) {
    case "loading":
      return <p className="text-muted-foreground">Loading…</p>;
    case "no-folder":
      return (
        <>
          <Message title="No folder open" body="Open the folder of a project from GitHub to start working." />
          <Button width="full" onClick={() => vscode.postMessage({ type: "run-command", command: "open-folder" })}>
            Open folder
          </Button>
          <Button width="full" variant="secondary" onClick={() => vscode.postMessage({ type: "run-command", command: "clone" })}>
            Get a copy of a GitHub repository
          </Button>
        </>
      );
    case "not-a-repository":
      return (
        <>
          <Message
            title="This folder isn't a copy of a GitHub repository"
            body="Folio works with folders copied (cloned) from a GitHub repository. Open one, or get a copy of one."
          />
          <Button width="full" variant="secondary" onClick={() => vscode.postMessage({ type: "run-command", command: "clone" })}>
            Get a copy of a GitHub repository
          </Button>
        </>
      );
    case "error":
      return <Message title="Something went wrong" body={state.message} tone="danger" />;
    case "ready":
      return <ReadyView state={state} {...props} />;
  }
}

function ReadyView({ state, result, plan, prForm, closePrForm }: ViewProps & { state: ReadyState }) {
  const onPublished = state.branch !== null && state.branch === state.defaultBranch;
  const changed = state.changedFiles.length;
  // Their forms close when they finish, so their news is shown here.
  const notice = useNotice(result, ["create-draft", "abort"]);
  const noticeLine = notice && (
    <p role="status" className="text-success">
      {notice}
    </p>
  );

  // Until the interrupted update is undone, every other action would be refused.
  if (state.operationInProgress) {
    return (
      <>
        <header className="flex items-baseline justify-between gap-2">
          <h1 className="text-sm font-semibold break-all">{state.repositoryName}</h1>
        </header>
        <InterruptedUpdate result={result} />
        {noticeLine}
      </>
    );
  }

  return (
    <>
      <header className="flex items-baseline justify-between gap-2">
        <h1 className="text-sm font-semibold break-all">{state.repositoryName}</h1>
        <SyncBadge state={state} />
      </header>
      {noticeLine}



      <Card>
        <p className="text-xs uppercase tracking-wide text-muted-foreground">
          {onPublished ? "You are viewing" : "Current draft"}
        </p>
        <p className="font-medium break-all">
          {onPublished ? "The published version" : (state.branch ?? "No draft selected")}
        </p>

        {onPublished && changed > 0 && (
          <div>
            <p className="text-warning">You have changes that aren't in a draft yet.</p>
            <p className="text-muted-foreground">Create a draft to keep them. Your changes come with you.</p>
          </div>
        )}
        {!onPublished && changed === 0 && (
          <p className="text-muted-foreground">Everything is saved in a version.</p>
        )}
        {!onPublished && changed > 0 && (
          <p className="text-warning">
            {changed === 1
              ? "1 file changed since your last version"
              : `${changed} files changed since your last version`}
          </p>
        )}
        {changed > 0 && <ChangedFiles files={state.changedFiles} deleted={state.deletedFiles} />}
        {state.skippedFiles.length > 0 && (
          <p className="text-xs text-muted-foreground break-all">
            Not included in versions: {state.skippedFiles.join(", ")} (temporary, system or password files).
          </p>
        )}
      </Card>

      {plan ? (
        <CombinePanel plan={plan} result={result} />
      ) : (
        <SyncAction state={state} result={result} onPublished={onPublished} />
      )}

      {onPublished ? (
        <NewDraft state={state} result={result} primary />
      ) : (
        <>
          <SaveVersion state={state} result={result} />
          {!plan && (
            <PullRequestSection state={state} result={result} form={prForm} closeForm={closePrForm} />
          )}
          {changed === 0 && <NewDraft state={state} result={result} />}
        </>
      )}
    </>
  );
}

/** A rebase or merge left half-done (another tool, a crash): offer the way back. */
function InterruptedUpdate({ result }: { result: OperationResult | null }) {
  const op = useOperation("abort", result, () => undefined);
  return (
    <Card>
      <p className="font-medium text-warning">An update was interrupted</p>
      <p className="text-muted-foreground">
        Some files may show both versions mixed together. Undo it to put your files back exactly as they
        were before it started. A safety copy is kept either way.
      </p>
      <Button
        width="full"
        disabled={op.busy}
        onClick={() => {
          op.start();
          vscode.postMessage({ type: "abort-operation" });
        }}
      >
        {op.busy ? "Undoing…" : "Undo the interrupted update"}
      </Button>
      {op.error && (
        <p role="alert" className="text-danger">
          {op.error}
        </p>
      )}
    </Card>
  );
}

function SyncBadge({ state }: { state: ReadyState }) {
  if (state.needsSignIn) {
    return (
      <button
        type="button"
        className="cursor-pointer text-xs text-link hover:underline shrink-0"
        onClick={() => vscode.postMessage({ type: "sign-in" })}
      >
        Sign in to GitHub
      </button>
    );
  }
  if (state.noAccess) {
    return (
      <span
        className="text-xs text-warning shrink-0"
        title="Your GitHub account can't open this repository. Ask its owners for access, or sign in to VS Code with the account that has it."
      >
        ● No access on GitHub
      </span>
    );
  }
  if (state.offline) {
    return (
      <span className="text-xs text-muted-foreground shrink-0" title="Couldn't reach GitHub">
        ○ Offline
      </span>
    );
  }
  if (!state.sync) return null;
  const { behind, draftChanged } = state.sync;
  if (behind === 0 && draftChanged > 0) {
    return <span className="text-xs text-warning shrink-0">● Your draft changed on GitHub</span>;
  }
  if (behind === 0) {
    return (
      <span className="text-xs text-success shrink-0" title={lastChecked(state.lastChecked)}>
        ● Up to date
      </span>
    );
  }
  return (
    <span className="text-xs text-warning shrink-0">
      ● {behind === 1 ? "1 new published version" : `${behind} new published versions`}
    </span>
  );
}

/** Brings in what others published. Only shown when there is something new. */
function SyncAction({
  state,
  result,
  onPublished,
}: {
  state: ReadyState;
  result: OperationResult | null;
  onPublished: boolean;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const [files, setFiles] = useState<string[]>([]);
  const op = useOperation("sync", result, () => undefined);
  const handled = useRef<number | null>(null);

  useEffect(() => {
    if (!result || handled.current === result.id) return;
    if (result.operation !== "sync" && result.operation !== "combine") return;
    handled.current = result.id;
    setNotice(result.ok ? (result.notice ?? null) : null);
    setFiles(result.ok ? [] : (result.files ?? []));
  }, [result]);

  const behind = state.sync?.behind ?? 0;
  const draftChanged = onPublished ? 0 : (state.sync?.draftChanged ?? 0);
  const unsaved = state.changedFiles.length > 0;
  const blocked = !onPublished && unsaved;

  if (behind === 0 && draftChanged === 0 && !op.error && !notice) return null;

  return (
    <Card>
      {(behind > 0 || draftChanged > 0) && (
        <>
          <p>
            {onPublished
              ? "Others published changes since you last looked."
              : behind > 0
                ? "Others published changes. Bring them into your draft to stay up to date."
                : "Someone added changes to this draft on GitHub (for example a reviewer's suggestion). Bring them in before updating the pull request."}
          </p>
          <Button
            width="full"
            variant="secondary"
            disabled={op.busy || blocked}
            onClick={() => {
              setNotice(null);
              setFiles([]);
              op.start();
              vscode.postMessage({ type: "sync" });
            }}
          >
            {op.busy ? "Syncing…" : "Get latest changes"}
          </Button>
          {blocked && (
            <p className="text-xs text-muted-foreground">Save your changes as a version first.</p>
          )}
        </>
      )}
      {notice && <p role="status" className="text-success">{notice}</p>}
      {/* A clash isn't a failure: nothing was touched, so no alarming red. */}
      {op.error && <p className={files.length > 0 ? "text-warning" : "text-danger"}>{op.error}</p>}
      {files.length > 0 && <ChangedFiles files={files} />}
    </Card>
  );
}

/**
 * The choices left after a sync with clashes. Nothing has changed in the
 * user's files yet; cancelling is always safe.
 */
function CombinePanel({ plan, result }: { plan: CombinePlan; result: OperationResult | null }) {
  const [answers, setAnswers] = useState<Record<string, Side>>({});
  const op = useOperation("combine", result, () => setAnswers({}));
  const them = plan.theirName || "the published version";
  const theirs = plan.theirName ? `${plan.theirName}'s` : "Published";
  const count = plan.conflicts.length;
  const answered = plan.conflicts.filter((c) => answers[c.id]).length;

  return (
    <Card>
      <p className="font-medium">
        {plan.alreadyPublished
          ? "Your changes are already in the published version"
          : count === 0
          ? `Folio can combine your changes with ${them}'s`
          : count === 1
            ? `1 change clashes with ${them}'s`
            : `${count} changes clash with ${them}'s`}
      </p>
      <p className="text-muted-foreground">
        {plan.alreadyPublished
          ? "Its pull request was probably merged. Catch up to continue from the published version; nothing of yours is lost."
          : count === 0
          ? "Nothing clashes once the changes are compared value by value."
          : "Choose which value to keep. Nothing changes until you press Finish."}
      </p>

      {plan.conflicts.map((conflict) => (
        <ConflictCard
          key={conflict.id}
          conflict={conflict}
          theirs={theirs}
          answer={answers[conflict.id]}
          disabled={op.busy}
          onAnswer={(side) => setAnswers((current) => ({ ...current, [conflict.id]: side }))}
        />
      ))}

      {plan.autoMerged.length > 0 && (
        <p className="text-xs text-muted-foreground break-all">
          Combined automatically: {plan.autoMerged.join(", ")}
        </p>
      )}
      {plan.versions > 1 && !plan.alreadyPublished && (
        <p className="text-xs text-muted-foreground">
          Your {plan.versions} versions will become one, keeping all their descriptions.
        </p>
      )}
      {op.error && <p role="alert" className="text-danger">{op.error}</p>}

      <div className="flex gap-2">
        <Button
          disabled={answered < count || op.busy}
          onClick={() => {
            op.start();
            vscode.postMessage({ type: "finish-combine", answers });
          }}
        >
          {op.busy
            ? "Combining…"
            : plan.alreadyPublished
              ? "Catch up"
              : count === 0
                ? "Combine"
                : answered < count
                  ? `Finish (${count - answered} left)`
                  : "Finish"}
        </Button>
        <Button
          variant="secondary"
          disabled={op.busy}
          onClick={() => vscode.postMessage({ type: "cancel-combine" })}
        >
          Cancel
        </Button>
      </div>
    </Card>
  );
}

function ConflictCard({
  conflict,
  theirs,
  answer,
  disabled,
  onAnswer,
}: {
  conflict: Conflict;
  theirs: string;
  answer: Side | undefined;
  disabled: boolean;
  onAnswer: (side: Side) => void;
}) {
  let where: string;
  let hint: string | null = null;
  let mine: string;
  let other: string;
  let mineTitle: string | undefined;
  let otherTitle: string | undefined;

  switch (conflict.kind) {
    case "cell":
      where = `${conflict.row} · ${conflict.column}`;
      hint = conflict.base === null ? null : `was ${show(conflict.base)}`;
      mine = show(conflict.mine);
      other = show(conflict.theirs);
      break;
    case "row": {
      where = `Row ${conflict.row}`;
      const describe = (row: string[] | null) =>
        row === null
          ? "Deleted"
          : row.map((value, i) => `${conflict.header[i] ?? `column ${i + 1}`}: ${show(value)}`).join(" · ");
      mine = describe(conflict.mine);
      other = describe(conflict.theirs);
      break;
    }
    case "value": {
      where = conflict.path.length === 0 ? "Whole file" : conflict.path.map((segment) => (segment === "" ? "(empty name)" : segment)).join(" › ");
      if (conflict.base !== null) hint = `was ${showJson(conflict.base).text}`;
      else if (conflict.mine !== null && conflict.theirs !== null) hint = "new";
      const gone = conflict.base !== null ? "Deleted" : "Not there";
      const m = conflict.mine === null ? { text: gone } : showJson(conflict.mine);
      const t = conflict.theirs === null ? { text: gone } : showJson(conflict.theirs);
      mine = m.text;
      other = t.text;
      mineTitle = "title" in m ? m.title : undefined;
      otherTitle = "title" in t ? t.title : undefined;
      break;
    }
    case "file":
      where = "Whole file";
      mine = conflict.mine === "deleted" ? "Deleted" : "Your version";
      other = conflict.theirs === "deleted" ? "Deleted" : `${theirs} version`;
      break;
  }

  return (
    <div className="flex flex-col gap-1.5 rounded-sm border border-border p-2">
      <p className="text-xs text-muted-foreground break-all">
        {conflict.file} · <span className="text-foreground">{where}</span>
        {hint && <> · {hint}</>}
      </p>
      <div className="grid grid-cols-2 gap-1.5">
        <Choice label="Yours" value={mine} title={mineTitle} selected={answer === "mine"} disabled={disabled} onClick={() => onAnswer("mine")} />
        <Choice label={theirs} value={other} title={otherTitle} selected={answer === "theirs"} disabled={disabled} onClick={() => onAnswer("theirs")} />
      </div>
    </div>
  );
}

function Choice({
  label,
  value,
  title,
  selected,
  disabled,
  onClick,
}: {
  label: string;
  value: string;
  title?: string | undefined;
  selected: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex cursor-pointer flex-col items-start gap-0.5 rounded-sm border px-2 py-1.5 text-left disabled:opacity-50",
        selected ? "border-ring bg-secondary" : "border-border hover:bg-secondary/60",
      )}
    >
      <span className="text-xs text-muted-foreground">{selected ? `✓ ${label}` : label}</span>
      <span className="font-medium break-all" title={title}>{value}</span>
    </button>
  );
}

/**
 * Everything about sharing the draft: creating its pull request, showing how
 * the review is going, and sending new versions to it.
 */
function PullRequestSection({
  state,
  result,
  form,
  closeForm,
}: {
  state: ReadyState;
  result: OperationResult | null;
  form: PullRequestForm | null;
  closeForm: () => void;
}) {
  const opening = useOperation("open-pr-form", result, () => undefined);
  const sending = useOperation("send-draft", result, () => undefined);
  const [notice, setNotice] = useState<string | null>(null);
  const handled = useRef<number | null>(null);

  useEffect(() => {
    if (!result || handled.current === result.id || !result.ok) return;
    if (result.operation !== "create-pr" && result.operation !== "send-draft") return;
    handled.current = result.id;
    setNotice(result.notice ?? null);
  }, [result]);

  const { draft, pullRequest: pr } = state;
  if (!draft) return null;
  if (!state.githubRepo) {
    return (
      <Card>
        <p className="text-muted-foreground">
          This folder isn't linked to a repository on github.com, so Folio can't send this draft for review.
          Your versions are kept on this computer.
        </p>
      </Card>
    );
  }
  if (form) return <CreatePullRequestForm form={form} result={result} close={closeForm} />;

  const unsaved = state.changedFiles.length > 0;
  const open = pr && pr.state === "open";

  if (!open) {
    if (pr?.state === "merged" && draft.unsent === 0) {
      return (
        <Card>
          <p className="font-medium text-success">Published ✓</p>
          <p className="text-muted-foreground">
            Pull request <PrLink pr={pr} /> was merged. Your changes are in the published version.
          </p>
        </Card>
      );
    }
    if (draft.versions === 0) return null;
    return (
      <div className="flex flex-col gap-1">
        <Button
          width="full"
          variant="secondary"
          disabled={opening.busy}
          onClick={() => {
            opening.start();
            vscode.postMessage({ type: "open-pr-form" });
          }}
        >
          {opening.busy ? "Connecting to GitHub…" : "Create pull request"}
        </Button>
        {unsaved && (
          <p className="text-xs text-muted-foreground">Changes not saved as a version won't be included.</p>
        )}
        {opening.error && <p role="alert" className="text-danger">{opening.error}</p>}
        {notice && <p role="status" className="text-success">{notice}</p>}
      </div>
    );
  }

  const review = {
    approved: { text: "Approved ✓ Ready to be published.", tone: "text-success" },
    "changes-requested": { text: "Changes were requested. Open it to see the comments.", tone: "text-warning" },
    waiting: {
      text:
        pr.requestedReviewers.length > 0
          ? `Waiting for review from ${pr.requestedReviewers.join(", ")}.`
          : "Waiting for review.",
      tone: "text-muted-foreground",
    },
  }[pr.review];

  return (
    <Card>
      <p className="text-xs uppercase tracking-wide text-muted-foreground">Pull request</p>
      <p className="font-medium break-words">
        {pr.title} <PrLink pr={pr} />
      </p>
      <p className={review.tone}>{pr.draft ? "Marked as draft on GitHub." : review.text}</p>
      {draft.unsent > 0 && (
        <>
          <p className="text-warning">Your draft has changes the pull request doesn't show yet.</p>
          <Button
            width="full"
            variant="secondary"
            disabled={sending.busy}
            onClick={() => {
              setNotice(null);
              sending.start();
              vscode.postMessage({ type: "send-draft" });
            }}
          >
            {sending.busy ? "Sending…" : "Update pull request"}
          </Button>
        </>
      )}
      {sending.error && <p role="alert" className="text-danger">{sending.error}</p>}
      {notice && <p role="status" className="text-success">{notice}</p>}
    </Card>
  );
}

function PrLink({ pr }: { pr: { number: number; url: string } }) {
  return (
    <button
      type="button"
      className="cursor-pointer text-link hover:underline"
      onClick={() => vscode.postMessage({ type: "open-url", url: pr.url })}
    >
      #{pr.number}
    </button>
  );
}

function CreatePullRequestForm({
  form,
  result,
  close,
}: {
  form: PullRequestForm;
  result: OperationResult | null;
  close: () => void;
}) {
  const [title, setTitle] = useState(form.title);
  const [body, setBody] = useState(form.body);
  const [reviewers, setReviewers] = useState<string[]>([]);
  const [combine, setCombine] = useState(form.versions > 1);
  const op = useOperation("create-pr", result, close);
  const valid = title.trim().length > 0;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid || op.busy) return;
    op.start();
    vscode.postMessage({ type: "create-pr", title, body, reviewers, combine: combine && form.versions > 1 });
  };

  return (
    <Card>
      <form className="flex flex-col gap-2" onSubmit={submit} onKeyDown={escapeTo(close, op.busy, title === form.title && body === form.body)}>
        <p className="font-medium">Create pull request</p>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Title</span>
          <Input
            autoFocus
            value={title}
            maxLength={256}
            disabled={op.busy}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Description (optional)</span>
          <Textarea value={body} disabled={op.busy} onChange={(e) => setBody(e.target.value)} />
        </label>

        {form.people.length > 0 && (
          <fieldset className="flex flex-col gap-1">
            <legend className="text-xs text-muted-foreground">
              Reviewers (optional; GitHub may also add them automatically)
            </legend>
            <div className="flex flex-wrap gap-1">
              {form.people.map((person) => {
                const selected = reviewers.includes(person.login);
                return (
                  <button
                    key={person.login}
                    type="button"
                    aria-pressed={selected}
                    disabled={op.busy}
                    onClick={() =>
                      setReviewers((current) =>
                        selected ? current.filter((l) => l !== person.login) : [...current, person.login],
                      )
                    }
                    className={cn(
                      "cursor-pointer rounded-sm border px-2 py-0.5 text-xs",
                      selected ? "border-ring bg-secondary" : "border-border hover:bg-secondary/60",
                    )}
                  >
                    {selected ? `✓ ${person.login}` : person.login}
                  </button>
                );
              })}
            </div>
          </fieldset>
        )}

        {form.versions > 1 && (
          <label className="flex items-start gap-2 rounded-sm border border-border p-2">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={combine}
              disabled={op.busy}
              onChange={(e) => setCombine(e.target.checked)}
            />
            <span>
              <span className="font-medium">Combine my {form.versions} versions into one</span>
              <span className="block text-xs text-muted-foreground">
                Reviewers see one clear change instead of many small steps. All your descriptions are kept.
              </span>
            </span>
          </label>
        )}

        {op.error && <p role="alert" className="text-danger">{op.error}</p>}
        <div className="flex gap-2">
          <Button type="submit" disabled={!valid || op.busy}>
            {op.busy ? "Creating…" : "Create pull request"}
          </Button>
          <Button type="button" variant="secondary" disabled={op.busy} onClick={close}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

const show = (value: string) => (value === "" ? "(empty)" : value);

const JSON_PREVIEW_CHARS = 80;

/** A JSON value (compact text) as people would read it: plain strings without quotes, long structures cut short. */
function showJson(text: string): { text: string; title?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { text };
  }
  // Strings can be as long as structures (and hold line breaks): cut them the same way, keeping the full text as a tooltip.
  if (typeof parsed === "string") {
    return parsed.length > JSON_PREVIEW_CHARS
      ? { text: `${parsed.slice(0, JSON_PREVIEW_CHARS)}…`, title: parsed }
      : { text: show(parsed) };
  }
  if (typeof parsed === "object" && parsed !== null && text.length > JSON_PREVIEW_CHARS) {
    return { text: `${text.slice(0, JSON_PREVIEW_CHARS)}…`, title: text };
  }
  return { text };
}

/** "Checked GitHub 3 minutes ago", for the status badge's tooltip. */
function lastChecked(at: number | null): string {
  if (!at) return "Not checked with GitHub yet";
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "Checked GitHub just now";
  return minutes === 1 ? "Checked GitHub 1 minute ago" : `Checked GitHub ${minutes} minutes ago`;
}

const MAX_FILES_SHOWN = 8;

function ChangedFiles({ files, deleted = [] }: { files: string[]; deleted?: string[] }) {
  const shown = files.slice(0, MAX_FILES_SHOWN);
  return (
    <ul className="flex flex-col gap-0.5">
      {shown.map((file) => (
        <li key={file} className="min-w-0">
          {deleted.includes(file) ? (
            <span className="block truncate text-muted-foreground line-through" title={`${file} (deleted)`}>
              {file}
            </span>
          ) : (
            <button
              type="button"
              className="block w-full cursor-pointer truncate text-left text-link hover:underline"
              title={file}
              onClick={() => vscode.postMessage({ type: "open-file", path: file })}
            >
              {file}
            </button>
          )}
        </li>
      ))}
      {files.length > shown.length && (
        <li className="text-muted-foreground">and {files.length - shown.length} more</li>
      )}
    </ul>
  );
}

/**
 * Tracks one operation from click to result: busy while waiting, the error if
 * it failed, and `onDone` once it succeeded.
 */
/** The latest success message of `operations`, until another operation finishes. */
function useNotice(result: OperationResult | null, operations: Operation[]): string | null {
  const [notice, setNotice] = useState<string | null>(null);
  const handled = useRef<number | null>(null);
  useEffect(() => {
    if (!result || handled.current === result.id) return;
    handled.current = result.id;
    setNotice(result.ok && operations.includes(result.operation) ? (result.notice ?? null) : null);
  }, [result, operations]);
  return notice;
}

function useOperation(operation: Operation, result: OperationResult | null, onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handled = useRef<number | null>(null);

  useEffect(() => {
    if (!busy || !result || result.operation !== operation || handled.current === result.id) return;
    handled.current = result.id;
    setBusy(false);
    if (result.ok) {
      setError(null);
      onDone();
    } else {
      setError(result.error);
    }
  }, [result, busy, operation, onDone]);

  const start = () => {
    handled.current = result?.id ?? null;
    setError(null);
    setBusy(true);
  };
  return { busy, error, start, clearError: () => setError(null) };
}

function NewDraft({
  state,
  result,
  primary = false,
}: {
  state: ReadyState;
  result: OperationResult | null;
  primary?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const close = () => {
    setOpen(false);
    setTitle("");
  };
  const op = useOperation("create-draft", result, close);

  if (!open) {
    return (
      <Button width="full" variant={primary ? "primary" : "secondary"} onClick={() => setOpen(true)}>
        New draft
      </Button>
    );
  }

  const valid = slugify(title).length > 0;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid || op.busy) return;
    op.start();
    vscode.postMessage({ type: "create-draft", title });
  };

  return (
    <Card>
      <form className="flex flex-col gap-2" onSubmit={submit} onKeyDown={escapeTo(close, op.busy, title.trim() === "")}>
        <label className="flex flex-col gap-1">
          <span className="font-medium">What are you working on?</span>
          <Input
            autoFocus
            value={title}
            placeholder="e.g. December fees"
            disabled={op.busy}
            onChange={(event) => {
              setTitle(event.target.value);
              op.clearError();
            }}
          />
        </label>
        <p className="text-xs text-muted-foreground break-all">
          {valid
            ? `Draft name: ${buildBranchName(title, state.branchPrefix)}`
            : "Use at least one letter or number."}
        </p>
        {op.error && <p role="alert" className="text-danger">{op.error}</p>}
        <div className="flex gap-2">
          <Button type="submit" disabled={!valid || op.busy}>
            {op.busy ? "Creating…" : "Create draft"}
          </Button>
          <Button type="button" variant="secondary" disabled={op.busy} onClick={close}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

function SaveVersion({ state, result }: { state: ReadyState; result: OperationResult | null }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const close = () => {
    setOpen(false);
    setMessage("");
  };
  const op = useOperation("save-version", result, close);
  const nothingToSave = state.changedFiles.length === 0;

  if (!open) {
    return (
      <Button
        width="full"
        variant={nothingToSave ? "secondary" : "primary"}
        disabled={nothingToSave}
        title={nothingToSave ? "Edit a file first" : undefined}
        onClick={() => setOpen(true)}
      >
        Save version
      </Button>
    );
  }

  const valid = message.trim().length > 0;
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!valid || op.busy) return;
    op.start();
    vscode.postMessage({ type: "save-version", message });
  };

  return (
    <Card>
      <form className="flex flex-col gap-2" onSubmit={submit} onKeyDown={escapeTo(close, op.busy, message.trim() === "")}>
        <label className="flex flex-col gap-1">
          <span className="font-medium">What changed?</span>
          <Textarea
            autoFocus
            value={message}
            placeholder="e.g. Update EUR and USD fees for December"
            disabled={op.busy}
            onChange={(event) => {
              setMessage(event.target.value);
              op.clearError();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit();
            }}
          />
        </label>
        <p className="text-xs text-muted-foreground">
          Your colleagues will read this when they review the draft.
        </p>
        {op.error && <p role="alert" className="text-danger">{op.error}</p>}
        <div className="flex gap-2">
          <Button type="submit" disabled={!valid || op.busy}>
            {op.busy ? "Saving…" : "Save version"}
          </Button>
          <Button type="button" variant="secondary" disabled={op.busy} onClick={close}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** Escape closes a form only when nothing was typed in it, so no text is lost by accident. */
function escapeTo(close: () => void, busy: boolean, untouched: boolean) {
  return (event: KeyboardEvent) => {
    if (event.key === "Escape" && !busy && untouched) close();
  };
}

function Message({
  title,
  body,
  tone = "neutral",
}: {
  title: string;
  body: string;
  tone?: "neutral" | "warning" | "danger";
}) {
  const color = { neutral: "", warning: "text-warning", danger: "text-danger" }[tone];
  return (
    <Card>
      <p className={`font-medium ${color}`}>{title}</p>
      <p className="text-muted-foreground">{body}</p>
    </Card>
  );
}
