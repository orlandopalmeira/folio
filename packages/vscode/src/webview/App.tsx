import { useEffect, useState } from "react";
import type { FolioState, HostToWebview } from "../shared/messages";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { vscode } from "@/lib/vscode";

export function App() {
  const [state, setState] = useState<FolioState>({ kind: "loading" });

  useEffect(() => {
    const onMessage = (event: MessageEvent<HostToWebview>) => {
      if (event.data.type === "state") setState(event.data.state);
    };
    window.addEventListener("message", onMessage);
    vscode.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <main className="flex flex-col gap-3 p-3">
      <StateView state={state} />
    </main>
  );
}

function StateView({ state }: { state: FolioState }) {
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
      return <ReadyView state={state} />;
  }
}

function ReadyView({ state }: { state: Extract<FolioState, { kind: "ready" }> }) {
  const onMainVersion = state.branch !== null && state.branch === state.defaultBranch;
  const unsaved = state.changedFiles.length;

  return (
    <>
      <header className="flex items-baseline justify-between">
        <h1 className="text-sm font-semibold">{state.repositoryName}</h1>
        <span className="text-xs text-success">● Up to date</span>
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
          {onMainVersion ? "You are viewing" : "Current draft"}
        </p>
        <p className="font-medium break-all">
          {onMainVersion ? "The published version" : (state.branch ?? "No draft selected")}
        </p>
        {unsaved > 0 && (
          <p className="text-warning">
            {unsaved === 1 ? "1 file with unsaved changes" : `${unsaved} files with unsaved changes`}
          </p>
        )}
      </Card>

      {onMainVersion ? (
        <Button width="full" disabled title="Coming soon">
          New draft
        </Button>
      ) : (
        <Button width="full" disabled title="Coming soon">
          Save version
        </Button>
      )}
    </>
  );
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
