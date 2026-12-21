import { Value } from "typebox/value";
import {
  WorkerTranscriptCommitRequestFrameSchema,
  type WorkerTranscriptCommitRequestFrame,
  type WorkerTranscriptMessage,
} from "./schema/worker-admission.js";
import {
  checkWorkerProtocolJson,
  WORKER_PROTOCOL_MAX_MEDIA_PAYLOAD_BYTES,
} from "./schema/worker-protocol-primitives.js";
import { isWorkerTextFrameWithinBudget } from "./worker-text-budget.js";

// Keep the text-budget API on this module for existing importers; the core lives in the leaf
// `worker-text-budget.ts` so `worker-inference.ts` can use it without a cycle through
// `worker-admission.ts`.
export { isWorkerTextFrameWithinBudget } from "./worker-text-budget.js";

export function isWorkerTranscriptFrameWithinBudget(
  frame: WorkerTranscriptCommitRequestFrame,
): boolean {
  try {
    return (
      !checkWorkerProtocolJson(frame) &&
      Value.Check(WorkerTranscriptCommitRequestFrameSchema, frame) &&
      isWorkerTextFrameWithinBudget(frame, { messages: frame.params.messages, residual: "context" })
    );
  } catch {
    return false;
  }
}

export function takeFittingWorkerTranscriptBatch(
  frame: WorkerTranscriptCommitRequestFrame,
): WorkerTranscriptMessage[] {
  const batch: WorkerTranscriptMessage[] = [];
  const prefixBytes = [0];
  try {
    const envelope = { ...frame, params: { ...frame.params, messages: [] } };
    const envelopeBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    let bytes = 0;
    for (const message of frame.params.messages) {
      // The envelope includes both brackets. Each entry adds its JSON and any preceding comma.
      bytes += Buffer.byteLength(JSON.stringify(message), "utf8") + (batch.length > 0 ? 1 : 0);
      if (envelopeBytes + bytes > WORKER_PROTOCOL_MAX_MEDIA_PAYLOAD_BYTES) {
        break;
      }
      batch.push(message);
      prefixBytes.push(bytes);
    }
    // Count each serialized entry once, but check all text, replay and image leaves as usual.
    const withinBudget = (messages: WorkerTranscriptMessage[]) =>
      isWorkerTextFrameWithinBudget(
        envelope,
        { messages, residual: "context" },
        { additionalBytes: prefixBytes[messages.length] },
      );
    // The Gateway also admits a transcript frame only within the worker text budget (per-message
    // and context text, replay, non-image and residual ceilings). Every budget term grows with the
    // prefix, so keep the longest transport-fitting prefix that also passes it.
    if (batch.length > 0 && !withinBudget(batch)) {
      let fits = 0;
      let exceeds = batch.length;
      while (exceeds - fits > 1) {
        const middle = Math.floor((fits + exceeds) / 2);
        if (withinBudget(batch.slice(0, middle))) {
          fits = middle;
        } else {
          exceeds = middle;
        }
      }
      batch.length = fits;
    }
  } catch {
    // Never return an unchecked prefix when serialization fails.
    return [];
  }
  return batch;
}
