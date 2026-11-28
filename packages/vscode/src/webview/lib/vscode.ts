import type { WebviewToHost } from "../../shared/messages";

interface VsCodeApi {
  postMessage(message: WebviewToHost): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

/** acquireVsCodeApi may only be called once per webview. */
export const vscode: VsCodeApi = acquireVsCodeApi();
