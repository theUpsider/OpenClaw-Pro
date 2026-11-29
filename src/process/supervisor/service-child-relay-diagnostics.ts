import { performance } from "node:perf_hooks";
import type { Duplex, Readable } from "node:stream";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import {
  encodeServiceChildMessage,
  readServiceChildMessage,
  type ServiceChildAnchorMessage,
} from "./service-child-protocol.js";

type AnchorChannelState = "starting" | "active" | "closing" | "closed" | "identity-lost";

/**
 * Cheap liveness read for the direct child when its exit was never observed.
 * The POSIX relay host's direct child IS the group anchor in linux-subreaper
 * mode, so `unknown` (no anchor pid to probe) and `false` (proven-dead) are
 * distinct from a live anchor on the other side of a broken control channel.
 */
function describeAnchorAlive(
  childExited: boolean,
  anchorPid: number | undefined,
): "true" | "false" | "unknown" {
  if (childExited) {
    return "false";
  }
  if (anchorPid === undefined) {
    return "unknown";
  }
  return isPidDefinitelyDead(anchorPid) ? "false" : "true";
}

/**
 * Build the fallback message for an anchor channel that closed without a
 * matching closing receipt.
 *
 * The bare string was identical whether the anchor died before it ever emitted
 * `ready` or the receipt was lost after it, so a live failure could not be told
 * apart from a stalled handshake. The observable state now travels with it,
 * including whether the direct child (the group anchor on linux-subreaper) was
 * seen to exit, its liveness when it was not, and whether the control channel
 * ended in a clean EOF or an error.
 */
export function describeMissingReceipt(
  state: AnchorChannelState,
  childExited: boolean,
  child: { exitCode: number | null; signalCode: NodeJS.Signals | null },
  childError: unknown,
  controlError: unknown,
  control: Duplex | null,
  lineage: Readable | null,
  useLinuxSubreaper: boolean,
  anchorPid: number | undefined,
  commandPid: number | undefined,
  generation: string,
  constructionStartedAt: number,
  anchorStderrReason?: string,
): string {
  return (
    "anchor channel closed without a matching closing receipt (" +
    "readiness=" +
    (state === "starting" ? "none" : "observed") +
    ", childExited=" +
    childExited +
    ", anchorExited=" +
    childExited +
    ", exitCode=" +
    (child.exitCode ?? "none") +
    ", exitSignal=" +
    (child.signalCode ?? "none") +
    ", observedError=" +
    (childError ? "process" : controlError ? "control" : "none") +
    ", controlEnded=" +
    (control?.readableEnded ?? false) +
    ", controlEnd=" +
    (controlError ? "error" : control?.readableEnded ? "eof" : "error") +
    ", lineageEnded=" +
    (lineage?.readableEnded ?? false) +
    ", elapsedMs=" +
    Math.round(performance.now() - constructionStartedAt) +
    ", treeOwnership=" +
    (useLinuxSubreaper ? "linux-subreaper" : "process-group") +
    ", anchorPid=" +
    (anchorPid ?? "none") +
    ", anchorAlive=" +
    describeAnchorAlive(childExited, anchorPid) +
    ", commandPid=" +
    (commandPid ?? "none") +
    ", generation=" +
    generation +
    ", anchorStderr=" +
    (anchorStderrReason === undefined ? "none" : JSON.stringify(anchorStderrReason)) +
    ")"
  );
}

/**
 * Route one inbound relay-channel frame on the POSIX relay host.
 *
 * Extracted from the relay host so its capped source stays within the
 * file-length budget; the host keeps every authority and passes its closures.
 */
export function routeRelayMessage(
  raw: unknown,
  useWindowsJobAnchor: boolean,
  generation: string,
  handleAnchorMessage: (message: ServiceChildAnchorMessage) => void,
  recordSignalError: (error: Error) => boolean,
  loseIdentity: (message: string) => void,
): void {
  const message = readServiceChildMessage(raw);
  if (!message || typeof message !== "object") {
    if (useWindowsJobAnchor) {
      loseIdentity("invalid anchor message");
    }
    return;
  }
  if (useWindowsJobAnchor) {
    if (!("sequence" in message)) {
      loseIdentity("invalid anchor message");
      return;
    }
    handleAnchorMessage(message);
    return;
  }
  if (message.generation !== generation) {
    return;
  }
  if (message.type === "relay-error") {
    if (!recordSignalError(new Error(message.error))) {
      loseIdentity(message.error);
    }
  }
}

export type { AnchorChannelState };

/**
 * The anchor's last, pre-`ready` word when it exits non-zero.
 *
 * The anchor is a detached child-subreaper process: its stdout/stderr are inherited
 * by the relay host's pipe, but the relay destroys its own duplicate writers, so the
 * anchor must write this line itself. It reaches the host through the inherited pipe
 * even when the control channel is already gone — the live shape. Kept here rather
 * than in the anchor so the capped anchor source stays within its line budget.
 */
export function formatAnchorExitLine(code: number, reason: string | undefined): string {
  return `openclaw: service child group anchor exiting with code ${code} before ready: ${
    reason ?? "unspecified"
  }\n`;
}

/** The best-effort control frame carrying the same reason when that channel is still open. */
export function encodeAnchorExitFrame(
  generation: string,
  sequence: number,
  code: number,
  reason: string | undefined,
): string {
  return encodeServiceChildMessage({
    type: "startup-error",
    anchorPid: process.pid,
    error: `anchor exited with code ${code} before ready: ${reason ?? "unspecified"}`,
    generation,
    sequence,
  });
}
