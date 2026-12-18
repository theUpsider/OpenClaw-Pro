import { DocReviewError } from "../errors.js";
import { reviewSessionId } from "./ids.js";
import type { Annotation } from "./model.js";

/**
 * One review session gives every annotation a common time axis: the offset from the
 * session start. Timestamps alone do not order a session that spans devices.
 */
export type ReviewSession = {
  id: string;
  documentId: string;
  revisionId: string;
  startedAt: string;
  startedAtMs: number;
};

export function startReviewSession(input: {
  documentId: string;
  revisionId: string;
  startedAt?: string;
  id?: string;
}): ReviewSession {
  const startedAt = input.startedAt ?? new Date().toISOString();
  const startedAtMs = Date.parse(startedAt);
  if (!Number.isFinite(startedAtMs)) {
    throw new DocReviewError("invalid-input", "the review session needs an ISO start timestamp");
  }
  if (input.documentId.trim().length === 0 || input.revisionId.trim().length === 0) {
    throw new DocReviewError("invalid-input", "a review session needs a document and a revision");
  }
  return {
    id: input.id ?? reviewSessionId(),
    documentId: input.documentId,
    revisionId: input.revisionId,
    startedAt: new Date(startedAtMs).toISOString(),
    startedAtMs,
  };
}

export function offsetMsAt(session: ReviewSession, at: string | number): number {
  const ms = typeof at === "number" ? at : Date.parse(at);
  if (!Number.isFinite(ms)) {
    throw new DocReviewError("invalid-input", "the annotation needs an ISO timestamp");
  }
  return Math.max(0, Math.round(ms - session.startedAtMs));
}

/** Reports annotations that break the session's ordering instead of silently sorting them. */
export function checkOffsetOrder(annotations: readonly Annotation[]): {
  monotonic: boolean;
  violations: string[];
} {
  const violations: string[] = [];
  let previous: number | undefined;
  for (const annotation of annotations) {
    if (previous !== undefined && annotation.offsetMs < previous) {
      violations.push(annotation.id);
    }
    previous = annotation.offsetMs;
  }
  return { monotonic: violations.length === 0, violations };
}
