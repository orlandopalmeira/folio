import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { buildBranchName, slugify } from "@folio/core";
import type { CombinePlan, Conflict, Side } from "@folio/core";
import type { FolioState, HostToWebview, Operation } from "../shared/messages";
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

  useEffect(() => {
    let id = 0;
    const onMessage = (event: MessageEvent<HostToWebview>) => {
      const message = event.data;
      if (message.type === "state") setState(message.state);
      if (message.type === "operation-result") setResult({ ...message, id: ++id });
      if (message.type === "combine-plan") setPlan(message.plan);
    };
    window.addEventListener("message", onMessage);
    vscode.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <main className="flex flex-col gap-3 p-3">
      <StateView state={state} result={result} plan={plan} />
    </main>
  );
}

interface ViewProps {
  result: OperationResult | null;
  plan: CombinePlan | null;
}

function StateView({ state, result, plan }: ViewProps & { state: FolioState }) {
  switch (state.kind) {
    case "loading":
      return <p className="text-muted-foreground">Loading…</p>;
    case "no-folder":
      return <Message title="No folder open" body="Open the folder of a project to start working." />;
    case "not-a-repository":
      return (
        <Message
          title="This folder isn't connected to GitHub"
          body="Folio works with folders cloned from a GitHub repository."
        />
      );
    case "error":
      return <Message title="Something went wrong" body={state.message} tone="danger" />;
    case "ready":
      return <ReadyView state={state} result={result} plan={plan} />;
  }
}

function ReadyView({ state, result, plan }: ViewProps & { state: ReadyState }) {
  const onPublished = state.branch !== null && state.branch === state.defaultBranch;
  const changed = state.changedFiles.length;

  return (
    <>
      <header className="flex items-baseline justify-between gap-2">
        <h1 className="text-sm font-semibold break-all">{state.repositoryName}</h1>
        <SyncBadge state={state} />
      </header>

      {state.operationInProgress && (
        <Message
          tone="warning"
          title="An update was interrupted"
          body="Your files are safe. Folio will soon be able to finish or undo this for you."
        />
      )}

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
        {changed > 0 && <ChangedFiles files={state.changedFiles} />}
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
          {changed === 0 && <NewDraft state={state} result={result} />}
        </>
      )}
    </>
  );
}

function SyncBadge({ state }: { state: ReadyState }) {
  if (state.offline) {
    return (
      <span className="text-xs text-muted-foreground shrink-0" title="Couldn't reach GitHub">
        ○ Offline
      </span>
    );
  }
  if (!state.sync) return null;
  const { behind } = state.sync;
  if (behind === 0) return <span className="text-xs text-success shrink-0">● Up to date</span>;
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
  const unsaved = state.changedFiles.length > 0;
  const blocked = !onPublished && unsaved;

  if (behind === 0 && !op.error && !notice) return null;

  return (
    <Card>
      {behind > 0 && (
        <>
          <p>
            {onPublished
              ? "Others published changes since you last looked."
              : "Others published changes. Bring them into your draft to stay up to date."}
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
      {notice && <p className="text-success">{notice}</p>}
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
        {count === 0
          ? `Folio can combine your changes with ${them}'s`
          : count === 1
            ? `1 change clashes with ${them}'s`
            : `${count} changes clash with ${them}'s`}
      </p>
      <p className="text-muted-foreground">
        {count === 0
          ? "Nothing clashes once rows are compared one by one."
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
      {plan.versions > 1 && (
        <p className="text-xs text-muted-foreground">
          Your {plan.versions} versions will become one, keeping all their descriptions.
        </p>
      )}
      {op.error && <p className="text-danger">{op.error}</p>}

      <div className="flex gap-2">
        <Button
          disabled={answered < count || op.busy}
          onClick={() => {
            op.start();
            vscode.postMessage({ type: "finish-combine", answers });
          }}
        >
          {op.busy ? "Combining…" : count === 0 ? "Combine" : "Finish"}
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
          : row
              .map((value, i) => [conflict.header[i], value] as const)
              .filter(([, value]) => value !== conflict.row)
              .map(([column, value]) => `${column}: ${show(value)}`)
              .join(" · ");
      mine = describe(conflict.mine);
      other = describe(conflict.theirs);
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
        <Choice label="Yours" value={mine} selected={answer === "mine"} disabled={disabled} onClick={() => onAnswer("mine")} />
        <Choice label={theirs} value={other} selected={answer === "theirs"} disabled={disabled} onClick={() => onAnswer("theirs")} />
      </div>
    </div>
  );
}

function Choice({
  label,
  value,
  selected,
  disabled,
  onClick,
}: {
  label: string;
  value: string;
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
      <span className="font-medium break-all">{value}</span>
    </button>
  );
}

const show = (value: string) => (value === "" ? "(empty)" : value);

const MAX_FILES_SHOWN = 8;

function ChangedFiles({ files }: { files: string[] }) {
  const shown = files.slice(0, MAX_FILES_SHOWN);
  return (
    <ul className="flex flex-col gap-0.5">
      {shown.map((file) => (
        <li key={file} className="truncate">
          <button
            type="button"
            className="cursor-pointer text-link hover:underline text-left"
            title={file}
            onClick={() => vscode.postMessage({ type: "open-file", path: file })}
          >
            {file}
          </button>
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
      <form className="flex flex-col gap-2" onSubmit={submit} onKeyDown={escapeTo(close, op.busy)}>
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
        {op.error && <p className="text-danger">{op.error}</p>}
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
      <form className="flex flex-col gap-2" onSubmit={submit} onKeyDown={escapeTo(close, op.busy)}>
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
        {op.error && <p className="text-danger">{op.error}</p>}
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

function escapeTo(close: () => void, busy: boolean) {
  return (event: KeyboardEvent) => {
    if (event.key === "Escape" && !busy) close();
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
