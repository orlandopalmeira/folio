import type { CombinePlan, DraftInfo, Person, PullRequest, Side } from "@folio/core";

/**
 * The contract between the extension host and the webview.
 * Both sides import these types, so a mismatch is a compile error.
 */

export type FolioState =
  | { kind: "no-folder" }
  | { kind: "not-a-repository" }
  | { kind: "loading" }
  | {
      kind: "ready";
      repositoryName: string;
      /** Null when HEAD is detached. */
      branch: string | null;
      defaultBranch: string | null;
      /** Files changed since the last saved version. */
      changedFiles: string[];
      operationInProgress: boolean;
      /** Prefix new drafts get, from the user's settings (e.g. "feature/"). */
      branchPrefix: string;
      /** Comparison with the published version (and GitHub's copy of the draft), as of the last fetch. */
      sync: { published: string; ahead: number; behind: number; draftChanged: number } | null;
      /** Current commit, so a pending combine plan can be dropped when it no longer applies. */
      head: string | null;
      /** Of `changedFiles`, the ones that were deleted. */
      deletedFiles: string[];
      /** New files Folio keeps out of versions (lock, system and password files). */
      skippedFiles: string[];
      /** When Folio last checked GitHub (ms since epoch), or null. */
      lastChecked: number | null;
      /** True when the last attempt to reach GitHub failed. */
      offline: boolean;
      /** True when GitHub refused the connection for lack of a sign-in. */
      needsSignIn: boolean;
      /** True when GitHub answered but this account can't see the repository. */
      noAccess: boolean;
      /** The current draft's versions and what was sent; null on the published version. */
      draft: DraftInfo | null;
      /** "owner/repo" when the folder comes from github.com. */
      githubRepo: string | null;
      /** The current draft's pull request, as last seen on GitHub. */
      pullRequest: PullRequest | null;
    }
  | { kind: "error"; message: string };

export type Operation =
  | "create-draft"
  | "save-version"
  | "sync"
  | "combine"
  | "open-pr-form"
  | "create-pr"
  | "send-draft"
  | "abort";

/** What the "Create pull request" form starts with. */
export interface PullRequestForm {
  title: string;
  body: string;
  versions: number;
  /** People who can be asked to review. */
  people: Person[];
}

export type HostToWebview =
  | { type: "state"; state: FolioState }
  | { type: "pr-form"; form: PullRequestForm }
  /** Choices waiting for the user after a sync with clashes; null when none. */
  | { type: "combine-plan"; plan: CombinePlan | null }
  /** Sent once an operation the webview asked for has finished. */
  | { type: "operation-result"; operation: Operation; ok: true; notice?: string }
  | {
      type: "operation-result";
      operation: Operation;
      ok: false;
      error: string;
      /** Files involved, e.g. the ones that clashed during a sync. */
      files?: string[];
    };

export type WebviewToHost =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "create-draft"; title: string }
  | { type: "save-version"; message: string }
  | { type: "sync" }
  /** Answers by conflict id. */
  | { type: "finish-combine"; answers: Record<string, Side> }
  | { type: "cancel-combine" }
  | { type: "open-pr-form" }
  | { type: "sign-in" }
  /** Undo a rebase/merge left half-done (by another tool or a crash). */
  | { type: "abort-operation" }
  | { type: "create-pr"; title: string; body: string; reviewers: string[]; combine: boolean }
  /** Sends new versions to an existing pull request. */
  | { type: "send-draft" }
  | { type: "open-url"; url: string }
  /** VS Code actions offered when there's no repository open. */
  | { type: "run-command"; command: "open-folder" | "clone" }
  | { type: "open-file"; path: string };
