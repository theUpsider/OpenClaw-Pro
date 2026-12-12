import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { WorkerAdmissionResponseFrame } from "./schema/worker-admission.js";
import {
  WORKER_HELLO_OK_PAYLOAD_KEYS,
  WORKER_HELLO_OK_POLICY_KEYS,
} from "./schema/worker-admission.js";
import type { ValidationError } from "./validation-errors.js";
import { validateWorkerAdmissionResponseFrame } from "./worker-response-validators.js";

const KNOWN_HELLO_PAYLOAD_KEYS = new Set<string>(WORKER_HELLO_OK_PAYLOAD_KEYS);
const KNOWN_HELLO_POLICY_KEYS = new Set<string>(WORKER_HELLO_OK_POLICY_KEYS);
/** Union branch of `workerResponseSchema` that carries the successful hello frame. */
const HELLO_FRAME_BRANCH = "anyOf/0";
/** Union branch that carries the error frame. */
const ERROR_FRAME_BRANCH = "anyOf/1";
const MAX_DIAGNOSTIC_VALUE_CHARS = 64;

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
 * keys are dropped before validation — payload-level keys and keys inside the nested `policy`
 * object, the two objects this schema closes. Everything below those stays strict.
 */
export function validateWorkerAdmissionResponseFrameTolerant(
  frame: unknown,
): WorkerAdmissionResponseValidation {
  const pruned = pruneUnknownHelloKeys(frame);
  if (validateWorkerAdmissionResponseFrame(pruned.frame)) {
    return {
      ok: true,
      frame: pruned.frame as WorkerAdmissionResponseFrame,
      ignoredKeys: pruned.ignoredKeys,
    };
  }
  return { ok: false, ignoredKeys: pruned.ignoredKeys, error: validationProblem(pruned.frame) };
}

/**
 * Describe the rejected frame for the worker's stderr warning: failing field path, the schema's
 * expectation and the value that was actually sent. The Gateway masks its own wire reason, so this
 * text is the only visible diagnostic.
 */
function validationProblem(frame: unknown): string | undefined {
  const errors = validateWorkerAdmissionResponseFrame.errors;
  const problem = firstRelevantProblem(errors, frame);
  if (!problem) {
    return undefined;
  }
  return describeProblem(problem, frame);
}

/**
 * TypeBox reports union branches side by side, so the first error of the `ok:true` branch
 * ("payload is missing") would mask the real one on an error frame. Prefer the first error reported
 * below the branch the frame actually claims, and fall back to the raw order.
 */
function firstRelevantProblem(
  errors: ValidationError[] | null,
  frame: unknown,
): ValidationError | undefined {
  if (!errors?.length) {
    return undefined;
  }
  const branch = isRecord(frame) && frame.ok === false ? ERROR_FRAME_BRANCH : HELLO_FRAME_BRANCH;
  return (
    errors.find(
      (error) => typeof error.schemaPath === "string" && error.schemaPath.includes(branch),
    ) ?? errors[0]
  );
}

function describeProblem(error: ValidationError, frame: unknown): string {
  const path =
    typeof error.instancePath === "string" && error.instancePath ? error.instancePath : "/";
  const keyword = typeof error.keyword === "string" ? error.keyword : "";
  if (keyword === "additionalProperties" || keyword === "required") {
    const property =
      keyword === "additionalProperties"
        ? error.params?.additionalProperty
        : error.params?.missingProperty;
    if (typeof property === "string" && property) {
      const expectation =
        keyword === "additionalProperties" ? "unexpected property" : "missing required property";
      return `${path} ${expectation} ${JSON.stringify(property)}`;
    }
  }
  const message = (typeof error.message === "string" && error.message) || keyword || "invalid";
  const actual = renderValue(readAtPath(frame, path));
  return actual === undefined ? `${path} ${message}` : `${path} ${message} (got ${actual})`;
}

function readAtPath(value: unknown, path: string): unknown {
  if (!path || path === "/") {
    return value;
  }
  let current = value;
  for (const segment of path.slice(1).split("/")) {
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (!isRecord(current) || !Object.hasOwn(current, key)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
}

/** Values may be payload-sized; keep the warning bounded. */
function renderValue(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  let rendered: string;
  try {
    rendered = JSON.stringify(value) ?? String(value);
  } catch {
    return undefined;
  }
  if (typeof rendered !== "string") {
    return undefined;
  }
  return rendered.length > MAX_DIAGNOSTIC_VALUE_CHARS
    ? `${rendered.slice(0, MAX_DIAGNOSTIC_VALUE_CHARS)}...`
    : rendered;
}

function pruneUnknownHelloKeys(frame: unknown): { frame: unknown; ignoredKeys: string[] } {
  // Only successful hello payloads grow over time; error responses keep their strict shape.
  if (!isRecord(frame) || frame.ok !== true || !isRecord(frame.payload)) {
    return { frame, ignoredKeys: [] };
  }
  const ignoredKeys: string[] = [];
  let payload = pruneUnknownKeys(frame.payload, KNOWN_HELLO_PAYLOAD_KEYS, "", ignoredKeys);
  const policy = payload.policy;
  if (isRecord(policy)) {
    const prunedPolicy = pruneUnknownKeys(policy, KNOWN_HELLO_POLICY_KEYS, "policy.", ignoredKeys);
    if (prunedPolicy !== policy) {
      // Never mutate the parsed frame; the caller keeps it for later frames.
      payload = { ...payload, policy: prunedPolicy };
    }
  }
  if (ignoredKeys.length === 0) {
    return { frame, ignoredKeys: [] };
  }
  return { frame: { ...frame, payload }, ignoredKeys };
}

function pruneUnknownKeys(
  record: Record<string, unknown>,
  knownKeys: Set<string>,
  prefix: string,
  ignoredKeys: string[],
): Record<string, unknown> {
  const collected = ignoredKeys.length;
  for (const key of Object.keys(record)) {
    if (!knownKeys.has(key)) {
      ignoredKeys.push(`${prefix}${key}`);
    }
  }
  if (ignoredKeys.length === collected) {
    return record;
  }
  const pruned: Record<string, unknown> = {};
  for (const key of knownKeys) {
    if (Object.hasOwn(record, key)) {
      pruned[key] = record[key];
    }
  }
  return pruned;
}
