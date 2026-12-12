import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { WorkerAdmissionResponseFrame } from "./schema/worker-admission.js";
import { WORKER_HELLO_OK_PAYLOAD_KEYS } from "./schema/worker-admission.js";
import { validateWorkerAdmissionResponseFrame } from "./worker-response-validators.js";

const KNOWN_HELLO_PAYLOAD_KEYS = new Set<string>(WORKER_HELLO_OK_PAYLOAD_KEYS);

export type WorkerAdmissionResponseValidation =
  | { ok: true; frame: WorkerAdmissionResponseFrame; ignoredKeys: readonly string[] }
  | { ok: false; ignoredKeys: readonly string[]; error?: string };

/**
 * Validate the Gateway admission response without rejecting fields this build does not know yet.
 *
 * A Gateway may run ahead of a node-owned worker bundle: it then adds optional `worker-hello-ok`
 * fields (for example `reportModelCalls`/`observeToolAttempts`). The response schema is closed, so a
 * closed check turns such a Gateway into a terminal, Gateway-loggless `invalid-handshake` even though
 * every field the worker reads is still valid. Known fields stay strictly validated; only unknown
 * payload keys are dropped before validation.
 */
export function validateWorkerAdmissionResponseFrameTolerant(
  frame: unknown,
): WorkerAdmissionResponseValidation {
  const pruned = pruneUnknownHelloPayloadKeys(frame);
  if (validateWorkerAdmissionResponseFrame(pruned.frame)) {
    return {
      ok: true,
      frame: pruned.frame as WorkerAdmissionResponseFrame,
      ignoredKeys: pruned.ignoredKeys,
    };
  }
  return { ok: false, ignoredKeys: pruned.ignoredKeys, error: firstValidationProblem() };
}

function firstValidationProblem(): string | undefined {
  const first = validateWorkerAdmissionResponseFrame.errors?.[0];
  if (!first) {
    return undefined;
  }
  const path =
    typeof first.instancePath === "string" && first.instancePath ? first.instancePath : "/";
  return `${path} ${first.message ?? first.keyword}`;
}

function pruneUnknownHelloPayloadKeys(frame: unknown): { frame: unknown; ignoredKeys: string[] } {
  // Only successful hello payloads grow over time; error responses keep their strict shape.
  if (!isRecord(frame) || frame.ok !== true || !isRecord(frame.payload)) {
    return { frame, ignoredKeys: [] };
  }
  const ignoredKeys = Object.keys(frame.payload).filter(
    (key) => !KNOWN_HELLO_PAYLOAD_KEYS.has(key),
  );
  if (ignoredKeys.length === 0) {
    return { frame, ignoredKeys: [] };
  }
  const payload: Record<string, unknown> = {};
  for (const key of WORKER_HELLO_OK_PAYLOAD_KEYS) {
    if (Object.hasOwn(frame.payload, key)) {
      payload[key] = frame.payload[key];
    }
  }
  return { frame: { ...frame, payload }, ignoredKeys };
}
