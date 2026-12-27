import { recordModelFallbackStop } from "../agents/model-fallback-stop.js";

export type WorkerNodeLossPath =
  | "node-transport-disconnected"
  | "node-receipt-interrupted"
  | "worker-readmission-deadline"
  | "worker-local-disconnect"
  | "worker-local-disconnect-or-readmission-deadline"
  | "unspecified";

export class WorkerNodeLostError extends Error {
  readonly code = "node-lost";
  canContinue = false;

  readonly path: WorkerNodeLossPath;
  readonly detail: string | undefined;

  constructor(options?: ErrorOptions & { path?: WorkerNodeLossPath; detail?: string }) {
    super(
      "The node disconnected before the turn finished. Tool effects may be unknown; verify state before retrying.",
      options,
    );
    this.name = "WorkerNodeLostError";
    this.path = options?.path ?? "unspecified";
    this.detail = options?.detail;
    recordModelFallbackStop(this);
  }
}
