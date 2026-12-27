import { isRecord } from "@openclaw/normalization-core";
import { normalizeTypeBoxValidationErrors } from "@openclaw/normalization-core/json-schema";
import type { TSchema } from "typebox";
import { Errors } from "typebox/schema";
import { Value } from "typebox/value";
import {
  WorkerTranscriptCommitRequestFrameSchema,
  WorkerTranscriptMessageSchema,
  type WorkerTranscriptCommitRequestFrame,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import {
  WorkerInferenceContextSchema,
  WorkerInferenceStartRequestFrameSchema,
  type WorkerInferenceStartRequestFrame,
} from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { checkWorkerProtocolJson } from "../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import {
  formatValidationErrors,
  type ValidationError,
} from "../../packages/gateway-protocol/src/validation-errors.js";
import { isWorkerTextFrameWithinBudget } from "../../packages/gateway-protocol/src/worker-text-budget.js";

export type WorkerFrameValidation =
  | { kind: "valid" }
  | { kind: "schema"; message: string }
  | { kind: "size" };

function schemaFailure(errors: readonly ValidationError[]): WorkerFrameValidation {
  return { kind: "schema", message: formatValidationErrors([...errors]) };
}

type MessageBranch = TSchema & {
  anyOf?: MessageBranch[];
  properties?: Record<string, { const?: unknown } | undefined>;
};

function messageBranches(schema: MessageBranch): MessageBranch[] {
  return schema.anyOf && !schema.properties ? schema.anyOf.flatMap(messageBranches) : [schema];
}

function errorsFor(schema: TSchema, value: unknown): ValidationError[] {
  return normalizeTypeBoxValidationErrors(Errors(schema, value)[1]);
}

// TypeBox caps errors and visits union branches in order, so a whole-frame report would
// describe the wrong message kind. Report against the branches matching the failing message.
function messageErrors(
  messages: unknown,
  union: TSchema,
  basePath: string,
): ValidationError[] | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }
  const index = messages.findIndex((message) => !Value.Check(union, message));
  if (index < 0) {
    return undefined;
  }
  const message: unknown = messages[index];
  if (!isRecord(message)) {
    return undefined;
  }
  const matches = (branch: MessageBranch, key: string) => {
    const expected = branch.properties?.[key]?.const;
    return expected === undefined || expected === message[key];
  };
  // Both inference user shapes share a role; only one carries runtimeContext.
  const sameShape = (branch: MessageBranch) =>
    message.role !== "user" ||
    Boolean(branch.properties?.runtimeContext) === "runtimeContext" in message;
  // SAFETY: MessageBranch only adds optional JSON Schema keywords to TSchema.
  const [best] = messageBranches(union as MessageBranch)
    .filter(
      (branch) => matches(branch, "role") && matches(branch, "customType") && sameShape(branch),
    )
    .map((branch) => errorsFor(branch, message))
    .toSorted((left, right) => left.length - right.length);
  for (const error of best ?? []) {
    error.instancePath = `${basePath}/${index}${error.instancePath}`;
  }
  return best;
}

export function checkWorkerInferenceStartRequestFrame(frame: unknown): WorkerFrameValidation {
  try {
    const jsonError = checkWorkerProtocolJson(frame);
    if (jsonError) {
      return schemaFailure([jsonError]);
    }
    if (!Value.Check(WorkerInferenceStartRequestFrameSchema, frame)) {
      const params = isRecord(frame) && isRecord(frame.params) ? frame.params : undefined;
      const context = params && isRecord(params.context) ? params.context : undefined;
      return schemaFailure(
        messageErrors(
          context?.messages,
          WorkerInferenceContextSchema.properties.messages.items,
          "/params/context/messages",
        ) ?? errorsFor(WorkerInferenceStartRequestFrameSchema, frame),
      );
    }
    const validFrame: WorkerInferenceStartRequestFrame = frame;
    return isWorkerTextFrameWithinBudget(validFrame, {
      ...validFrame.params.context,
      residual: "context",
    })
      ? { kind: "valid" }
      : { kind: "size" };
  } catch {
    return { kind: "schema", message: "frame could not be inspected" };
  }
}

export function checkWorkerTranscriptCommitFrame(
  frame: WorkerTranscriptCommitRequestFrame,
): WorkerFrameValidation {
  try {
    const jsonError = checkWorkerProtocolJson(frame);
    if (jsonError) {
      return schemaFailure([jsonError]);
    }
    if (!Value.Check(WorkerTranscriptCommitRequestFrameSchema, frame)) {
      return schemaFailure(
        messageErrors(
          // SAFETY: checkWorkerProtocolJson passed on a typed frame; only optional reads follow.
          (frame as { params?: { messages?: unknown } }).params?.messages,
          WorkerTranscriptMessageSchema,
          "/params/messages",
        ) ?? errorsFor(WorkerTranscriptCommitRequestFrameSchema, frame),
      );
    }
    return isWorkerTextFrameWithinBudget(frame, {
      messages: frame.params.messages,
      residual: "context",
    })
      ? { kind: "valid" }
      : { kind: "size" };
  } catch {
    return { kind: "schema", message: "frame could not be inspected" };
  }
}
