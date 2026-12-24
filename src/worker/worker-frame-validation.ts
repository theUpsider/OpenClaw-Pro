import { normalizeTypeBoxValidationErrors } from "@openclaw/normalization-core/json-schema";
import { Errors } from "typebox/schema";
import { Value } from "typebox/value";
import {
  WorkerTranscriptCommitRequestFrameSchema,
  type WorkerTranscriptCommitRequestFrame,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import {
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

export function checkWorkerInferenceStartRequestFrame(frame: unknown): WorkerFrameValidation {
  const jsonError = checkWorkerProtocolJson(frame);
  if (jsonError) {
    return schemaFailure([jsonError]);
  }
  if (!Value.Check(WorkerInferenceStartRequestFrameSchema, frame)) {
    return schemaFailure(
      normalizeTypeBoxValidationErrors(Errors(WorkerInferenceStartRequestFrameSchema, frame)[1]),
    );
  }
  const validFrame: WorkerInferenceStartRequestFrame = frame;
  return isWorkerTextFrameWithinBudget(validFrame, {
    ...validFrame.params.context,
    residual: "context",
  })
    ? { kind: "valid" }
    : { kind: "size" };
}

export function checkWorkerTranscriptCommitFrame(
  frame: WorkerTranscriptCommitRequestFrame,
): WorkerFrameValidation {
  const jsonError = checkWorkerProtocolJson(frame);
  if (jsonError) {
    return schemaFailure([jsonError]);
  }
  if (!Value.Check(WorkerTranscriptCommitRequestFrameSchema, frame)) {
    return schemaFailure(
      normalizeTypeBoxValidationErrors(Errors(WorkerTranscriptCommitRequestFrameSchema, frame)[1]),
    );
  }
  return isWorkerTextFrameWithinBudget(frame, {
    messages: frame.params.messages,
    residual: "context",
  })
    ? { kind: "valid" }
    : { kind: "size" };
}
