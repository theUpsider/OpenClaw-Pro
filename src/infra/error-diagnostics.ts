import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { redactSensitiveText } from "../logging/redact.js";
import { collectNestedErrorCandidates } from "./error-graph-internal.js";
import { formatErrorMessage } from "./errors.js";

const diagnostics = new WeakMap<object, string>();
// Opt-in caller-visible diagnostics, kept apart from the display channel above: an owner that
// attaches a stack trace for a terminal log must not thereby leak it into a tool/HTTP/RPC
// failure response. Only `formatErrorMessageForCaller` reads this map.
const callerDiagnostics = new WeakMap<object, string>();

export type ErrorDiagnosticChannel = "display" | "caller";

function channelDiagnostics(channel: ErrorDiagnosticChannel): WeakMap<object, string> {
  return channel === "caller" ? callerDiagnostics : diagnostics;
}

/** Owner-supplied text is masked for opaque credentials and bounded before either channel keeps it. */
function sanitizeDiagnostic(diagnostic: string): string {
  return sliceUtf16Safe(redactSensitiveText(diagnostic, { mode: "tools" }), 0, 2_048).trim();
}

export function attachErrorDiagnostic<T extends object>(
  error: T,
  diagnostic: string,
  channel: ErrorDiagnosticChannel = "display",
): T {
  channelDiagnostics(channel).set(error, sanitizeDiagnostic(diagnostic));
  return error;
}

/**
 * Attach a diagnostic the owner explicitly intends the *caller* to read, e.g. the reason a tool
 * halted on purpose in a response that is otherwise a fixed generic message. This is a deliberate
 * opt-in, separate from the display channel, which stays terminal display only.
 */
export function attachCallerErrorDiagnostic<T extends object>(error: T, diagnostic: string): T {
  return attachErrorDiagnostic(error, diagnostic, "caller");
}

function findDiagnostic(channel: WeakMap<object, string>, error: unknown): string | undefined {
  for (const candidate of collectNestedErrorCandidates(error)) {
    const diagnostic =
      candidate && typeof candidate === "object" ? channel.get(candidate) : undefined;
    if (diagnostic) {
      return diagnostic;
    }
  }
  return undefined;
}

export function copyErrorDiagnostic(source: unknown, target: object): void {
  const diagnostic = findDiagnostic(diagnostics, source);
  if (diagnostic) {
    diagnostics.set(target, diagnostic);
  }
}

function formatErrorMessageForChannel(
  error: unknown,
  message: string,
  channel: ErrorDiagnosticChannel,
): string {
  const diagnostic = findDiagnostic(channelDiagnostics(channel), error);
  return diagnostic ? `${message}\n${diagnostic}` : message;
}

export function formatErrorMessageForDisplay(
  error: unknown,
  message = formatErrorMessage(error),
  channel: ErrorDiagnosticChannel = "display",
): string {
  return formatErrorMessageForChannel(error, message, channel);
}

/**
 * Format a failure message for a caller-visible surface (tool/HTTP/RPC response). Appends only a
 * diagnostic attached on the caller channel; a display-only diagnostic or none keeps the message
 * exactly as given.
 */
export function formatErrorMessageForCaller(
  error: unknown,
  message = formatErrorMessage(error),
): string {
  return formatErrorMessageForChannel(error, message, "caller");
}
