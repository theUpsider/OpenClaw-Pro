import { isDeleted, isOpen, type Annotation } from "./model.js";
import type { Verdict, VerdictDecision } from "./verdict.js";

/**
 * Where a document stands for the reviewer. Derived on every read from the records the
 * review already keeps (revisions, remarks, verdicts and the lifecycle entries below); it is
 * never stored, so it cannot drift from the facts it summarizes.
 */
export const REVIEW_STATES = [
  "new",
  "in-review",
  "incorporating",
  "revised",
  "accepted",
  "returned",
  "released",
] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

/** List sections: what waits for the reviewer, what someone else works on, what is done. */
export const REVIEW_GROUPS = ["waiting", "working", "done", "technical"] as const;
export type ReviewGroup = (typeof REVIEW_GROUPS)[number];

/**
 * Reviewer actions that are not a verdict. Append-only like verdicts; a withdrawn accept
 * stays in the record and is only skipped by the derivation.
 */
export type LifecycleEntry =
  | {
      type: "incorporate";
      requestId?: string;
      at: string;
      by: string;
      /** The revision the agent was asked to work on; a newer one ends the wait. */
      baseRevisionId: string;
      /** "Einarbeiten und abnehmen": accept automatically when nothing was skipped. */
      accept: boolean;
    }
  | {
      type: "incorporate-cancelled";
      at: string;
      by: string;
      requestId: string;
      baseRevisionId: string;
    }
  | { type: "reopened"; at: string; by: string; note?: string }
  /** A mail draft released for sending: bound to exactly this text (sha256). */
  | { type: "release"; at: string; by: string; revisionId: string; sha256: string }
  | { type: "verdict-withdrawn"; at: string; by: string; verdictAt: string };

// A cancellation ends the wait without reviving an older auto-accept request.
export function latestIncorporation(lifecycle: readonly LifecycleEntry[], revisionId: string) {
  const latest = lifecycle.findLast(
    (entry) =>
      (entry.type === "incorporate" || entry.type === "incorporate-cancelled") &&
      entry.baseRevisionId === revisionId,
  );
  return latest?.type === "incorporate" ? latest : undefined;
}

export type RevisionFacts = {
  id: string;
  kind: "original" | "revision";
  createdAt: string;
  /** Written by the reviewer's own write-back, not by an agent or a new upload. */
  byReviewer: boolean;
  applied: number;
  skipped: number;
  notAccepted?: NotAcceptedReason;
};

export type NotAcceptedReason =
  | { reason: "skipped"; count: number; first: string }
  | { reason: "reopened" | "decided" | "expired" | "requestMismatch" };

export type DocumentStatus = {
  state: ReviewState;
  group: ReviewGroup;
  /** When the document entered this state. */
  since: string;
  revisionId: string;
  openAnnotations: number;
  verdict?: {
    decision: VerdictDecision;
    decidedAt: string;
    decidedBy: string;
    note?: string;
    auto?: boolean;
  };
  /** The agent was asked to incorporate the remarks into this revision. */
  incorporate?: { at: string; accept: boolean; stale?: boolean };
  /** For a revision by an agent: how many remarks it applied and skipped. */
  applied?: number;
  skipped?: number;
  notAccepted?: NotAcceptedReason;
  /** An accepted document moves to the archive at this time. */
  archiveAt?: string;
  /** A Workboard attachment nobody asked the reviewer about; listed apart and not counted. */
  technical?: boolean;
  /** The release a mail draft waits on: valid only for this revision and hash. */
  release?: { at: string; sha256: string };
};

export type StatusInput = {
  documentCreatedAt: string;
  documentName: string;
  current: RevisionFacts;
  annotations: readonly Annotation[];
  verdicts: readonly Verdict[];
  lifecycle: readonly LifecycleEntry[];
  /** The document came in automatically and its card asks the reviewer nothing. */
  technical: boolean;
  now: Date;
  autoArchiveMs: number;
  incorporateTimeoutMs: number;
};

const WAITING: ReadonlySet<ReviewState> = new Set(["new", "in-review", "revised"]);

function later(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function isAfter(a: string, b: string | undefined): boolean {
  return b === undefined || Date.parse(a) > Date.parse(b);
}

/**
 * The revision a verdict judged. New verdicts name it; older ones carry it only in the
 * hash key `<name>#<revisionId>`, and the oldest only by time.
 */
export function verdictRevisionId(verdict: Verdict, documentName: string): string | undefined {
  if (verdict.revisionId) {
    return verdict.revisionId;
  }
  const prefix = `${documentName}#`;
  const key = Object.keys(verdict.documentHashes).find((candidate) => candidate.startsWith(prefix));
  return key ? key.slice(prefix.length) : undefined;
}

function verdictCovers(verdict: Verdict, input: StatusInput): boolean {
  const revisionId = verdictRevisionId(verdict, input.documentName);
  if (revisionId) {
    return revisionId === input.current.id;
  }
  return !isAfter(input.current.createdAt, verdict.decidedAt);
}

/** The last verdict that still counts: not withdrawn and not followed by a reopen. */
export function effectiveVerdict(
  verdicts: readonly Verdict[],
  lifecycle: readonly LifecycleEntry[],
): Verdict | undefined {
  const withdrawn = new Set(
    lifecycle
      .filter((entry) => entry.type === "verdict-withdrawn")
      .map((entry) => (entry as { verdictAt: string }).verdictAt),
  );
  const verdict = verdicts.findLast((candidate) => !withdrawn.has(candidate.decidedAt));
  if (!verdict) {
    return undefined;
  }
  const reopened = lifecycle.findLast((entry) => entry.type === "reopened");
  return reopened && !isAfter(verdict.decidedAt, reopened.at) ? undefined : verdict;
}

/** The latest moment the reviewer did something on this review. */
export function lastReviewerTouch(input: {
  annotations: readonly Annotation[];
  verdicts: readonly Verdict[];
  lifecycle: readonly LifecycleEntry[];
}): string | undefined {
  let touched: string | undefined;
  for (const annotation of input.annotations) {
    for (const entry of annotation.history) {
      if (entry.origin === "human") {
        touched = later(touched, entry.at);
      }
    }
  }
  for (const verdict of input.verdicts) {
    if (verdict.origin !== "auto") {
      touched = later(touched, verdict.decidedAt);
    }
  }
  const cancelled = new Set<string>();
  for (const entry of input.lifecycle) {
    if (entry.type === "incorporate-cancelled") {
      cancelled.add(entry.requestId);
    }
  }
  for (const entry of input.lifecycle) {
    if (
      entry.type === "incorporate-cancelled" ||
      (entry.type === "incorporate" && entry.requestId && cancelled.has(entry.requestId))
    ) {
      continue;
    }
    touched = later(touched, entry.at);
  }
  return touched;
}

function groupOf(state: ReviewState, technical: boolean): ReviewGroup {
  if (state === "accepted") {
    return "done";
  }
  if (state === "incorporating" || state === "returned" || state === "released") {
    return "working";
  }
  return technical && state === "new" ? "technical" : "waiting";
}

/** One state per document, computed from its records. Old reviews get a sensible state too. */
export function deriveStatus(input: StatusInput): DocumentStatus {
  const open = input.annotations.filter(
    (annotation) => !isDeleted(annotation) && isOpen(annotation),
  );
  const base = { revisionId: input.current.id, openAnnotations: open.length };
  const verdict = effectiveVerdict(input.verdicts, input.lifecycle);
  const touched = lastReviewerTouch(input);
  const verdictFacts = verdict
    ? {
        decision: verdict.decision,
        decidedAt: verdict.decidedAt,
        decidedBy: verdict.decidedBy,
        ...(verdict.note ? { note: verdict.note } : {}),
        ...(verdict.origin === "auto" ? { auto: true } : {}),
      }
    : undefined;
  const revisionFacts =
    input.current.kind === "revision" && !input.current.byReviewer
      ? { applied: input.current.applied, skipped: input.current.skipped }
      : {};
  const notAccepted = input.current.notAccepted;
  let state: ReviewState;
  let since: string;
  let incorporate: DocumentStatus["incorporate"];
  let release: DocumentStatus["release"];
  if (verdict && verdict.decision !== "hold" && verdictCovers(verdict, input)) {
    state = verdict.decision === "accept" ? "accepted" : "returned";
    since = verdict.decidedAt;
  } else {
    const reopened = input.lifecycle.findLast((entry) => entry.type === "reopened");
    const request = latestIncorporation(input.lifecycle, input.current.id);
    const asked =
      request && isAfter(request.at, verdict?.decidedAt) && isAfter(request.at, reopened?.at)
        ? request
        : undefined;
    const waiting =
      asked && input.now.getTime() - Date.parse(asked.at) < input.incorporateTimeoutMs;
    const released = input.lifecycle.findLast(
      (entry): entry is Extract<LifecycleEntry, { type: "release" }> =>
        entry.type === "release" &&
        entry.revisionId === input.current.id &&
        isAfter(entry.at, verdict?.decidedAt) &&
        isAfter(entry.at, reopened?.at),
    );
    if (released) {
      state = "released";
      since = released.at;
      release = { at: released.at, sha256: released.sha256 };
    } else if (asked && waiting) {
      state = "incorporating";
      since = asked.at;
      incorporate = { at: asked.at, accept: asked.accept };
    } else if (!touched) {
      state = "new";
      since = input.current.kind === "revision" ? input.current.createdAt : input.documentCreatedAt;
    } else if (
      input.current.kind === "revision" &&
      !input.current.byReviewer &&
      isAfter(input.current.createdAt, touched)
    ) {
      state = "revised";
      since = input.current.createdAt;
    } else {
      state = "in-review";
      since = touched;
      if (asked) {
        incorporate = { at: asked.at, accept: asked.accept, stale: true };
      }
    }
  }
  const technical = input.technical && !touched;
  return {
    state,
    group: groupOf(state, technical),
    since,
    ...base,
    ...(verdictFacts ? { verdict: verdictFacts } : {}),
    ...(incorporate ? { incorporate } : {}),
    ...(release ? { release } : {}),
    ...revisionFacts,
    ...(notAccepted && (state === "revised" || state === "in-review") ? { notAccepted } : {}),
    ...(state === "accepted"
      ? { archiveAt: new Date(Date.parse(since) + input.autoArchiveMs).toISOString() }
      : {}),
    ...(technical ? { technical: true } : {}),
  };
}

/** Counted in "Wartet auf dich"; technical attachments are listed but never counted. */
export function waitsForReviewer(status: DocumentStatus): boolean {
  return status.group === "waiting" && WAITING.has(status.state);
}
