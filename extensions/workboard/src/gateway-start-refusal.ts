import type { WorkboardDispatchSkip } from "./store-inputs.js";

/**
 * Error text for an exact start that started nothing. A card held behind a busy lane is
 * a queue position, not a failure, so the operator learns why and when to retry.
 */
export function describeWorkboardStartRefusal(result: {
  skipped: readonly WorkboardDispatchSkip[];
  startFailures: readonly { error: string }[];
}): string {
  const queued = result.skipped[0];
  return queued
    ? `Card is queued: ${queued.ownerId} already has active Workboard work, and each lane runs one card at a time unless cards opt into parallel slots. Start it again once that slot frees.`
    : (result.startFailures[0]?.error ?? "Workboard card did not start.");
}
