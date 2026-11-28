import type { CombinePlan, Side } from "@folio/core";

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
      /** Comparison with the published version, as of the last fetch. */
      sync: { published: string; ahead: number; behind: number } | null;
      /** True when the last attempt to reach GitHub failed. */
      offline: boolean;
    }
  | { kind: "error"; message: string };

export type Operation = "create-draft" | "save-version" | "sync" | "combine";

export type HostToWebview =
  | { type: "state"; state: FolioState }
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
  | { type: "open-file"; path: string };
