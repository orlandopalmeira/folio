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
    }
  | { kind: "error"; message: string };

export type Operation = "create-draft" | "save-version";

export type HostToWebview =
  | { type: "state"; state: FolioState }
  /** Sent once an operation the webview asked for has finished. */
  | { type: "operation-result"; operation: Operation; ok: true }
  | { type: "operation-result"; operation: Operation; ok: false; error: string };

export type WebviewToHost =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "create-draft"; title: string }
  | { type: "save-version"; message: string }
  | { type: "open-file"; path: string };
