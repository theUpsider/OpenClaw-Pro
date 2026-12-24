import { DocReviewError } from "../errors.js";
import { assertOfficeRangeAnchor, assertPdfRectAnchor, assertTextQuoteAnchor } from "./anchors.js";
import { annotationId, replyId } from "./ids.js";
import {
  EDITABLE_TOOLS,
  MARK_COLORS,
  isDeleted,
  isQueued,
  ANNOTATION_ORIGINS,
  ANNOTATION_SEVERITIES,
  ANNOTATION_TOOLS,
  ANNOTATION_VIA,
  TRIAGE_STATES,
  type Annotation,
  type AnnotationAnchor,
  type AnnotationHistoryEntry,
  type AnnotationOrigin,
  type AnnotationProposal,
  type AnnotationReply,
  type AnnotationSeverity,
  type AnnotationTool,
  type AnnotationVia,
  type ResolutionState,
  type SpeechSegmentRef,
  type TriageState,
} from "./model.js";

/** Tools whose remark is the annotation: an empty body loses the review. */
const TOOLS_REQUIRING_BODY = new Set<AnnotationTool>(["note", "text-box", "comment", "stamp"]);

export type AuthorIdentity = { author: string; origin: AnnotationOrigin };

export type CreateAnnotationInput = {
  documentId: string;
  revisionId: string;
  tool: AnnotationTool;
  anchor: AnnotationAnchor;
  body?: string;
  color?: string;
  stamp?: string;
  author: string;
  origin: AnnotationOrigin;
  via: AnnotationVia;
  offsetMs: number;
  createdAt?: string;
  agentRunId?: string;
  severity?: AnnotationSeverity;
  proposal?: AnnotationProposal;
};

export function parseTool(value: unknown): AnnotationTool {
  const tool = typeof value === "string" ? (value as AnnotationTool) : undefined;
  if (!tool || !ANNOTATION_TOOLS.includes(tool)) {
    throw new DocReviewError(
      "invalid-input",
      `unknown annotation tool; expected one of ${ANNOTATION_TOOLS.join(", ")}`,
    );
  }
  return tool;
}

export function parseTriageState(value: unknown): TriageState {
  const state = typeof value === "string" ? (value as TriageState) : undefined;
  if (!state || !TRIAGE_STATES.includes(state)) {
    throw new DocReviewError(
      "invalid-input",
      `unknown triage state; expected one of ${TRIAGE_STATES.join(", ")}`,
    );
  }
  return state;
}

function parseOrigin(value: unknown): AnnotationOrigin {
  const origin = typeof value === "string" ? (value as AnnotationOrigin) : undefined;
  if (!origin || !ANNOTATION_ORIGINS.includes(origin)) {
    throw new DocReviewError("invalid-input", "an annotation needs an origin of agent or human");
  }
  return origin;
}

function parseVia(value: unknown, origin: AnnotationOrigin): AnnotationVia {
  const via = typeof value === "string" ? (value as AnnotationVia) : undefined;
  if (!via || !ANNOTATION_VIA.includes(via)) {
    throw new DocReviewError(
      "invalid-input",
      `unknown annotation source; expected one of ${ANNOTATION_VIA.join(", ")}`,
    );
  }
  if (origin === "agent" && via !== "agent") {
    throw new DocReviewError("invalid-input", "an agent annotation must carry the agent source");
  }
  if (origin === "human" && via === "agent") {
    throw new DocReviewError("invalid-input", "a human annotation cannot carry the agent source");
  }
  return via;
}

function parseSeverity(value: unknown): AnnotationSeverity | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const severity = typeof value === "string" ? (value as AnnotationSeverity) : undefined;
  if (!severity || !ANNOTATION_SEVERITIES.includes(severity)) {
    throw new DocReviewError(
      "invalid-input",
      `unknown severity; expected one of ${ANNOTATION_SEVERITIES.join(", ")}`,
    );
  }
  return severity;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DocReviewError("invalid-input", `${field} must be a non-empty string`);
  }
  return value;
}

function requireIsoTimestamp(value: unknown, field: string): string {
  const text = requireNonEmpty(value, field);
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    throw new DocReviewError("invalid-input", `${field} must be an ISO timestamp`);
  }
  return new Date(parsed).toISOString();
}

function requireOffsetMs(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new DocReviewError(
      "invalid-input",
      "the session offset must be a whole number of milliseconds from the review start",
    );
  }
  return value as number;
}

export function validateAnchor(anchor: AnnotationAnchor): AnnotationAnchor {
  switch (anchor.kind) {
    case "pdf-rect":
      assertPdfRectAnchor(anchor);
      return anchor;
    case "text-quote":
      assertTextQuoteAnchor(anchor);
      return anchor;
    case "office-range":
      assertOfficeRangeAnchor(anchor);
      return anchor;
    case "document":
      return { kind: "document" };
    default:
      throw new DocReviewError("invalid-input", "unknown annotation anchor kind");
  }
}

export function createAnnotation(input: CreateAnnotationInput): Annotation {
  const tool = parseTool(input.tool);
  const origin = parseOrigin(input.origin);
  const via = parseVia(input.via, origin);
  const anchor = validateAnchor(input.anchor);
  const author = requireNonEmpty(input.author, "author");
  const documentId = requireNonEmpty(input.documentId, "documentId");
  const revisionId = requireNonEmpty(input.revisionId, "revisionId");
  const offsetMs = requireOffsetMs(input.offsetMs);
  const createdAt = requireIsoTimestamp(input.createdAt ?? new Date().toISOString(), "createdAt");
  const body = typeof input.body === "string" ? input.body : "";
  if (TOOLS_REQUIRING_BODY.has(tool) && body.trim().length === 0) {
    throw new DocReviewError("invalid-input", `a ${tool} annotation needs its remark text`);
  }
  const severity = parseSeverity(input.severity);
  const annotation: Annotation = {
    id: annotationId(),
    documentId,
    revisionId,
    tool,
    anchor,
    body,
    origin,
    author,
    createdAt,
    offsetMs,
    via,
    triage: origin === "human" ? "accepted" : "pending",
    resolution: "open",
    replies: [],
    history: [],
  };
  if (input.color !== undefined) {
    annotation.color = requireNonEmpty(input.color, "color");
  }
  if (input.stamp !== undefined) {
    annotation.stamp = requireNonEmpty(input.stamp, "stamp");
  }
  if (input.agentRunId !== undefined) {
    annotation.agentRunId = requireNonEmpty(input.agentRunId, "agentRunId");
  }
  if (severity !== undefined) {
    annotation.severity = severity;
  }
  if (input.proposal !== undefined) {
    annotation.proposal = parseProposal(input.proposal);
  }
  annotation.history.push(historyEntry({ at: createdAt, by: author, origin, action: "created" }));
  return annotation;
}

function parseProposal(proposal: unknown): AnnotationProposal {
  if (typeof proposal !== "object" || proposal === null) {
    throw new DocReviewError("invalid-input", "a change proposal needs a replacement text");
  }
  const record = proposal as Record<string, unknown>;
  const replacement = typeof record.replacement === "string" ? record.replacement : undefined;
  if (replacement === undefined) {
    throw new DocReviewError("invalid-input", "a change proposal needs a replacement text");
  }
  const note = typeof record.note === "string" ? record.note : undefined;
  return note === undefined ? { replacement } : { replacement, note };
}

export function historyEntry(entry: {
  at: string;
  by: string;
  origin: AnnotationOrigin;
  action: AnnotationHistoryEntry["action"];
  note?: string;
  before?: unknown;
  after?: unknown;
  segment?: SpeechSegmentRef;
}): AnnotationHistoryEntry {
  const result: AnnotationHistoryEntry = {
    at: requireIsoTimestamp(entry.at, "history timestamp"),
    by: requireNonEmpty(entry.by, "history author"),
    origin: parseOrigin(entry.origin),
    action: entry.action,
  };
  if (entry.note !== undefined) {
    result.note = entry.note;
  }
  if (entry.before !== undefined) {
    result.before = entry.before;
  }
  if (entry.after !== undefined) {
    result.after = entry.after;
  }
  if (entry.segment !== undefined) {
    result.segment = entry.segment;
  }
  return result;
}

/** Immutable by construction: the caller's annotation object is never touched. */
function withHistory(annotation: Annotation, entry: AnnotationHistoryEntry): Annotation {
  return { ...annotation, history: [...annotation.history, entry] };
}

export type TriageChange = {
  state: TriageState;
  by: string;
  origin: AnnotationOrigin;
  note?: string;
  at?: string;
  /** Optional replacement remark, recorded as an edit next to the triage decision. */
  body?: string;
  proposal?: AnnotationProposal;
};

export function triageAnnotation(annotation: Annotation, change: TriageChange): Annotation {
  const state = parseTriageState(change.state);
  const by = requireNonEmpty(change.by, "author");
  const origin = parseOrigin(change.origin);
  const at = change.at ?? new Date().toISOString();
  if (state === annotation.triage) {
    throw new DocReviewError("invalid-input", `this annotation is already ${state}`);
  }
  const next: Annotation = { ...annotation, triage: state };
  if (change.body !== undefined) {
    next.body = change.body;
  }
  if (change.proposal !== undefined) {
    next.proposal = parseProposal(change.proposal);
  }
  return withHistory(
    next,
    historyEntry({
      at,
      by,
      origin,
      action: "triaged",
      before: {
        triage: annotation.triage,
        body: annotation.body,
        proposal: annotation.proposal ?? null,
      },
      after: { triage: next.triage, body: next.body, proposal: next.proposal ?? null },
      ...(change.note === undefined ? {} : { note: change.note }),
    }),
  );
}

export type EditChange = {
  body: string;
  by: string;
  origin: AnnotationOrigin;
  at?: string;
  note?: string;
  proposal?: AnnotationProposal;
};

/**
 * Editing keeps provenance: the origin and author of the original remark stay on the
 * record and the edit is one more history entry.
 */
export function editAnnotation(annotation: Annotation, change: EditChange): Annotation {
  const by = requireNonEmpty(change.by, "author");
  const origin = parseOrigin(change.origin);
  if (typeof change.body !== "string") {
    throw new DocReviewError("invalid-input", "an edit needs the new remark text");
  }
  const at = change.at ?? new Date().toISOString();
  const next: Annotation = { ...annotation, body: change.body, triage: "edited" };
  if (change.proposal !== undefined) {
    next.proposal = parseProposal(change.proposal);
  }
  return withHistory(
    next,
    historyEntry({
      at,
      by,
      origin,
      action: "edited",
      before: { body: annotation.body, proposal: annotation.proposal ?? null },
      after: { body: next.body, proposal: next.proposal ?? null },
      ...(change.note === undefined ? {} : { note: change.note }),
    }),
  );
}

/**
 * Appends one spoken segment. Speech only ever adds to the current text, so an edit made in
 * the meantime is kept; the triage stays as it was. A highlight that gains a spoken remark
 * becomes a comment, which is how Word write-back carries remark text.
 */
export function dictateIntoAnnotation(
  annotation: Annotation,
  change: {
    text: string;
    by: string;
    origin: AnnotationOrigin;
    at: string;
    segment: SpeechSegmentRef;
  },
): Annotation {
  const text = requireNonEmpty(change.text, "spoken text").trim();
  const before = annotation.body.trimEnd();
  const body = before.length === 0 ? text : `${before} ${text}`;
  const tool: AnnotationTool = annotation.tool === "highlight" ? "comment" : annotation.tool;
  return withHistory(
    { ...annotation, body, tool },
    historyEntry({
      at: change.at,
      by: change.by,
      origin: change.origin,
      action: "dictated",
      before: { body: annotation.body, tool: annotation.tool },
      after: { body, tool },
      segment: change.segment,
    }),
  );
}

export function attachProposal(
  annotation: Annotation,
  change: { proposal: AnnotationProposal; by: string; origin: AnnotationOrigin; at?: string },
): Annotation {
  const by = requireNonEmpty(change.by, "author");
  const origin = parseOrigin(change.origin);
  const proposal = parseProposal(change.proposal);
  return withHistory(
    { ...annotation, proposal },
    historyEntry({
      at: change.at ?? new Date().toISOString(),
      by,
      origin,
      action: "proposal-updated",
      before: { proposal: annotation.proposal ?? null },
      after: { proposal },
    }),
  );
}

export function setResolution(
  annotation: Annotation,
  change: {
    resolution: ResolutionState;
    by: string;
    origin: AnnotationOrigin;
    at?: string;
    note?: string;
    noChange?: boolean;
  },
): Annotation {
  const by = requireNonEmpty(change.by, "author");
  const origin = parseOrigin(change.origin);
  const action = change.resolution === "done" ? "resolved" : "reopened";
  const next: Annotation = { ...annotation, resolution: change.resolution };
  if (change.resolution === "done" && change.noChange) {
    next.noChange = true;
  } else {
    delete next.noChange;
  }
  return withHistory(
    next,
    historyEntry({
      at: change.at ?? new Date().toISOString(),
      by,
      origin,
      action,
      before: { resolution: annotation.resolution },
      after: { resolution: change.resolution },
      ...(change.note === undefined ? {} : { note: change.note }),
    }),
  );
}

export function replyToAnnotation(
  annotation: Annotation,
  reply: {
    author: string;
    origin: AnnotationOrigin;
    body: string;
    createdAt?: string;
    offsetMs: number;
  },
): Annotation {
  const author = requireNonEmpty(reply.author, "author");
  const origin = parseOrigin(reply.origin);
  const createdAt = reply.createdAt ?? new Date().toISOString();
  const entry: AnnotationReply = {
    id: replyId(),
    author,
    origin,
    body: requireNonEmpty(reply.body, "reply text"),
    createdAt: requireIsoTimestamp(createdAt, "createdAt"),
    offsetMs: requireOffsetMs(reply.offsetMs),
  };
  return withHistory(
    { ...annotation, replies: [...annotation.replies, entry] },
    historyEntry({ at: createdAt, by: author, origin, action: "replied" }),
  );
}

export function countByTriage(annotations: readonly Annotation[]): Record<TriageState, number> {
  const counts: Record<TriageState, number> = { pending: 0, accepted: 0, rejected: 0, edited: 0 };
  for (const annotation of annotations) {
    counts[annotation.triage] += 1;
  }
  return counts;
}

/** What a person may change on a remark in one step; every field is optional. */
export type AnnotationPatch = {
  body?: string;
  tool?: AnnotationTool;
  /** `null` removes the colour. */
  color?: string | null;
  triage?: TriageState;
  /** true: accepted with one click, the mark leaves the document until incorporated. */
  queued?: boolean;
  /** true deletes (restorable), false restores. */
  deleted?: boolean;
};

export type AnnotationExpectation = { historyLength?: number };

/** Reads the optional precondition of a change: the history length the caller last saw. */
export function parseExpectation(value: unknown): { expect?: { historyLength: number } } {
  if (value === undefined || value === null) {
    return {};
  }
  const length =
    typeof value === "object" ? (value as Record<string, unknown>).historyLength : undefined;
  if (!Number.isInteger(length) || (length as number) < 0) {
    throw new DocReviewError("invalid-input", "expect.historyLength must be a whole number");
  }
  return { expect: { historyLength: length as number } };
}

const PATCH_FIELDS = ["body", "tool", "color", "triage", "queued", "deleted"] as const;

function parseColor(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (
    typeof value === "string" &&
    (/^#[0-9a-fA-F]{6}$/.test(value) || (MARK_COLORS as readonly string[]).includes(value))
  ) {
    return value;
  }
  throw new DocReviewError(
    "invalid-input",
    `unknown colour; expected #rrggbb or one of ${MARK_COLORS.join(", ")}`,
  );
}

/** Reads an untrusted patch object; unknown fields are refused by name. */
export function parsePatch(value: unknown): AnnotationPatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DocReviewError("invalid-input", "a change needs a patch object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(PATCH_FIELDS as readonly string[]).includes(key)) {
      throw new DocReviewError("invalid-input", `unknown change field ${key}`);
    }
  }
  const patch: AnnotationPatch = {};
  if (record.body !== undefined) {
    if (typeof record.body !== "string") {
      throw new DocReviewError("invalid-input", "body must be a string");
    }
    patch.body = record.body;
  }
  if (record.tool !== undefined) {
    const tool = parseTool(record.tool);
    if (!EDITABLE_TOOLS.includes(tool)) {
      throw new DocReviewError(
        "invalid-input",
        `a remark can be switched to ${EDITABLE_TOOLS.join(", ")} only`,
      );
    }
    patch.tool = tool;
  }
  if (record.color !== undefined) {
    patch.color = parseColor(record.color);
  }
  if (record.triage !== undefined) {
    patch.triage = parseTriageState(record.triage);
  }
  for (const flag of ["queued", "deleted"] as const) {
    if (record[flag] !== undefined) {
      if (typeof record[flag] !== "boolean") {
        throw new DocReviewError("invalid-input", `${flag} must be true or false`);
      }
      patch[flag] = record[flag];
    }
  }
  return patch;
}

/**
 * Applies one person's change. A patch that changes nothing returns the same record
 * without a history entry, so undo and redo can be repeated safely. A deleted remark
 * accepts nothing but its restore; a stale expectation changes nothing.
 */
export function updateAnnotation(
  annotation: Annotation,
  patch: AnnotationPatch,
  change: { by: string; origin: AnnotationOrigin; at?: string; expect?: AnnotationExpectation },
): Annotation {
  const by = requireNonEmpty(change.by, "author");
  const origin = parseOrigin(change.origin);
  const at = requireIsoTimestamp(change.at ?? new Date().toISOString(), "history timestamp");
  const expected = change.expect?.historyLength;
  if (expected !== undefined && expected !== annotation.history.length) {
    throw new DocReviewError(
      "invalid-input",
      "this remark changed meanwhile; reload the review and try again",
    );
  }
  const deleted = isDeleted(annotation);
  const otherFields = PATCH_FIELDS.filter(
    (field) => field !== "deleted" && patch[field] !== undefined,
  );
  if (deleted && patch.deleted !== false && otherFields.length > 0) {
    throw new DocReviewError("invalid-input", "this remark was deleted; restore it first");
  }
  const next: Annotation = { ...annotation };
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const record = (field: string, from: unknown, to: unknown) => {
    before[field] = from ?? null;
    after[field] = to ?? null;
  };
  if (patch.body !== undefined && patch.body !== annotation.body) {
    record("body", annotation.body, patch.body);
    next.body = patch.body;
  }
  if (patch.tool !== undefined && patch.tool !== annotation.tool) {
    record("tool", annotation.tool, patch.tool);
    next.tool = patch.tool;
  }
  if (patch.color !== undefined && patch.color !== (annotation.color ?? null)) {
    record("color", annotation.color, patch.color);
    if (patch.color === null) {
      delete next.color;
    } else {
      next.color = patch.color;
    }
  }
  if (patch.triage !== undefined && patch.triage !== annotation.triage) {
    record("triage", annotation.triage, patch.triage);
    next.triage = patch.triage;
  }
  if (patch.queued !== undefined && patch.queued !== (annotation.queuedAt !== undefined)) {
    record("queued", annotation.queuedAt !== undefined, patch.queued);
    if (patch.queued) {
      next.queuedAt = at;
    } else {
      delete next.queuedAt;
    }
  }
  let action: AnnotationHistoryEntry["action"] = "updated";
  if (patch.deleted !== undefined && patch.deleted !== deleted) {
    record("deleted", deleted, patch.deleted);
    if (patch.deleted) {
      next.deletedAt = at;
      next.deletedBy = by;
      action = "deleted";
    } else {
      delete next.deletedAt;
      delete next.deletedBy;
      action = "restored";
    }
  }
  if (Object.keys(after).length === 0) {
    return annotation;
  }
  if (!isDeleted(next) && TOOLS_REQUIRING_BODY.has(next.tool) && next.body.trim().length === 0) {
    throw new DocReviewError("invalid-input", `a ${next.tool} annotation needs its remark text`);
  }
  return withHistory(next, historyEntry({ at, by, origin, action, before, after }));
}

/** The passage an anchor covers, normalised for comparison; undefined for general notes. */
function anchorKey(anchor: AnnotationAnchor): string | undefined {
  switch (anchor.kind) {
    case "text-quote":
      return anchor.range
        ? `t:${anchor.range.start}:${anchor.range.end}`
        : `q:${anchor.quote}:${anchor.prefix ?? ""}:${anchor.suffix ?? ""}`;
    case "office-range":
      return `o:${anchor.part}:${anchor.start}:${anchor.end}`;
    case "pdf-rect": {
      const r = anchor.rect;
      const round = (n: number) => Math.round(n * 2) / 2;
      return `p:${anchor.page}:${round(r.x)}:${round(r.y)}:${round(r.width)}:${round(r.height)}`;
    }
    default:
      return undefined;
  }
}

/** True when the anchor names no text at all (an empty or whitespace-only selection). */
export function isEmptySpan(anchor: AnnotationAnchor): boolean {
  switch (anchor.kind) {
    case "text-quote":
      return (
        anchor.quote.trim().length === 0 ||
        (anchor.range !== undefined && anchor.range.end <= anchor.range.start)
      );
    case "office-range":
      return (
        anchor.end <= anchor.start || (anchor.quote !== undefined && anchor.quote.trim() === "")
      );
    case "pdf-rect":
      return anchor.rect.width <= 0 || anchor.rect.height <= 0;
    default:
      return false;
  }
}

/**
 * A live remark this new one would repeat exactly: same revision, tool, passage and text.
 * Creating it again would only stack an identical mark on top of the first.
 */
export function findCongruent(
  annotations: readonly Annotation[],
  candidate: Pick<Annotation, "revisionId" | "tool" | "anchor" | "body">,
): Annotation | undefined {
  const key = anchorKey(candidate.anchor);
  if (key === undefined) {
    return undefined;
  }
  return annotations.find(
    (annotation) =>
      !isDeleted(annotation) &&
      // An accepted, hidden mark waits for its revision; a new mark there is meant anew.
      !isQueued(annotation) &&
      annotation.triage !== "rejected" &&
      annotation.resolution === "open" &&
      annotation.revisionId === candidate.revisionId &&
      annotation.tool === candidate.tool &&
      annotation.body.trim() === candidate.body.trim() &&
      anchorKey(annotation.anchor) === key,
  );
}
