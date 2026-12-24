import { DocReviewError } from "../errors.js";
import { isOpen, type Annotation } from "./model.js";

export const VERDICT_DECISIONS = ["accept", "rework", "reject", "hold"] as const;
export type VerdictDecision = (typeof VERDICT_DECISIONS)[number];

export type Verdict = {
  decision: VerdictDecision;
  documentHashes: Record<string, string>;
  unresolvedAnnotationIds: string[];
  decidedBy: string;
  decidedAt: string;
  acknowledgedOpenAnnotations: boolean;
  note?: string;
  feedback?: string;
  /** The revision this verdict judged; older verdicts carry it only in documentHashes. */
  revisionId?: string;
  /** `auto`: recorded by "Einarbeiten und abnehmen" after every remark was applied. */
  origin?: "human" | "auto";
};

export function parseDecision(value: unknown): VerdictDecision {
  if (typeof value !== "string" || !VERDICT_DECISIONS.includes(value as VerdictDecision)) {
    throw new DocReviewError(
      "invalid-input",
      `a verdict is accept, rework, reject or hold; received ${JSON.stringify(value ?? null)}`,
    );
  }
  return value as VerdictDecision;
}

/**
 * A remark is unresolved only while it is open *and* not rejected: a rejected remark is
 * a decision, not an open item. This matches `isOpen`, which the status counts use, so the
 * verdict and the status agree on what "open" means.
 */
export function unresolvedFrom(annotations: readonly Annotation[]): string[] {
  return annotations.filter((annotation) => isOpen(annotation)).map((annotation) => annotation.id);
}

function parseHashes(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DocReviewError(
      "invalid-input",
      "a verdict records the hash of every document it covers",
    );
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) {
    throw new DocReviewError(
      "invalid-input",
      "a verdict records the hash of every document it covers",
    );
  }
  const hashes: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new DocReviewError("invalid-input", `the recorded hash for ${key} is not a hash`);
    }
    hashes[key] = raw;
  }
  return hashes;
}

export type CreateVerdictInput = {
  decision: unknown;
  documentHashes: unknown;
  decidedBy: unknown;
  decidedAt?: string;
  annotations: readonly Annotation[];
  acknowledgedOpenAnnotations?: boolean;
  note?: string;
  feedback?: string;
  revisionId?: string;
  origin?: "human" | "auto";
};

/**
 * One record for the whole judgement. An accept that still has open annotations must
 * name them *and* acknowledge them; otherwise the verdict is refused rather than
 * quietly resolved.
 */
export function createVerdict(input: CreateVerdictInput): Verdict {
  const decision = parseDecision(input.decision);
  const documentHashes = parseHashes(input.documentHashes);
  const decidedBy =
    typeof input.decidedBy === "string" && input.decidedBy.trim().length > 0
      ? input.decidedBy
      : undefined;
  if (!decidedBy) {
    throw new DocReviewError("invalid-input", "a verdict names who decided");
  }
  const decidedAt = input.decidedAt ?? new Date().toISOString();
  const decidedAtMs = Date.parse(decidedAt);
  if (!Number.isFinite(decidedAtMs)) {
    throw new DocReviewError("invalid-input", "the verdict needs an ISO timestamp");
  }
  const unresolvedAnnotationIds = unresolvedFrom(input.annotations);
  const acknowledgedOpenAnnotations = input.acknowledgedOpenAnnotations === true;
  if (decision === "accept" && unresolvedAnnotationIds.length > 0 && !acknowledgedOpenAnnotations) {
    throw new DocReviewError(
      "invalid-input",
      `accepting leaves ${unresolvedAnnotationIds.length} open annotation(s); name and acknowledge them or choose rework, reject or hold`,
    );
  }
  const verdict: Verdict = {
    decision,
    documentHashes,
    unresolvedAnnotationIds,
    decidedBy,
    decidedAt: new Date(decidedAtMs).toISOString(),
    acknowledgedOpenAnnotations,
  };
  if (input.note !== undefined) {
    verdict.note = input.note;
  }
  if (input.feedback !== undefined) {
    verdict.feedback = input.feedback;
  }
  if (input.revisionId !== undefined) {
    verdict.revisionId = input.revisionId;
  }
  if (input.origin === "auto") {
    verdict.origin = "auto";
  }
  return verdict;
}
