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
      changedFiles: string[];
      operationInProgress: boolean;
    }
  | { kind: "error"; message: string };

export type HostToWebview = { type: "state"; state: FolioState };

export type WebviewToHost = { type: "ready" } | { type: "refresh" };
