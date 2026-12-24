/**
 * Annotation tools, in the two waves the review surface ships them.
 * Wave 1 is the first Control UI release, wave 2 follows in the same record shape.
 */
export const ANNOTATION_TOOL_WAVES = {
  highlight: 1,
  underline: 1,
  strikethrough: 1,
  note: 1,
  "text-box": 1,
  comment: 1,
  ink: 2,
  shape: 2,
  stamp: 2,
} as const;

export type AnnotationTool = keyof typeof ANNOTATION_TOOL_WAVES;

export const ANNOTATION_TOOLS: readonly AnnotationTool[] = Object.keys(
  ANNOTATION_TOOL_WAVES,
) as AnnotationTool[];

/** Tool triage state. Separate from resolution: judging a remark is not resolving it. */
export const TRIAGE_STATES = ["pending", "accepted", "rejected", "edited"] as const;
export type TriageState = (typeof TRIAGE_STATES)[number];

export const RESOLUTION_STATES = ["open", "done"] as const;
export type ResolutionState = (typeof RESOLUTION_STATES)[number];

export const ANNOTATION_ORIGINS = ["agent", "human"] as const;
export type AnnotationOrigin = (typeof ANNOTATION_ORIGINS)[number];

export const ANNOTATION_SEVERITIES = ["info", "minor", "major", "blocker"] as const;
export type AnnotationSeverity = (typeof ANNOTATION_SEVERITIES)[number];

export const ANNOTATION_VIA = ["ui", "dictation", "session-audio", "agent"] as const;
export type AnnotationVia = (typeof ANNOTATION_VIA)[number];

export type TextRange = { start: number; end: number };

export type PdfRect = { x: number; y: number; width: number; height: number };

export type PdfRectAnchor = {
  kind: "pdf-rect";
  page: number;
  rect: PdfRect;
  quadPoints?: number[];
};

export type TextQuoteAnchor = {
  kind: "text-quote";
  quote: string;
  fileSha256: string;
  range?: TextRange;
  prefix?: string;
  suffix?: string;
};

export type OfficeRangeAnchor = {
  kind: "office-range";
  part: string;
  start: number;
  end: number;
  fileSha256: string;
  quote?: string;
};

/** A general note: it belongs to the review, not to a passage. */
export type DocumentAnchor = { kind: "document" };

export type AnnotationAnchor = PdfRectAnchor | TextQuoteAnchor | OfficeRangeAnchor | DocumentAnchor;

export type AnnotationReply = {
  id: string;
  author: string;
  origin: AnnotationOrigin;
  body: string;
  createdAt: string;
  offsetMs: number;
};

export const ANNOTATION_HISTORY_ACTIONS = [
  "created",
  "triaged",
  "edited",
  "replied",
  "resolved",
  "reopened",
  "proposal-updated",
  "dictated",
  "updated",
  "deleted",
  "restored",
] as const;
export type AnnotationHistoryAction = (typeof ANNOTATION_HISTORY_ACTIONS)[number];

/** Append-only log entry. Entries carry what changed, never a replacement record. */
export type AnnotationHistoryEntry = {
  at: string;
  by: string;
  origin: AnnotationOrigin;
  action: AnnotationHistoryAction;
  note?: string;
  before?: unknown;
  after?: unknown;
  /** The spoken segment that wrote this entry; a replayed segment is recorded once. */
  segment?: SpeechSegmentRef;
};

export type SpeechSegmentRef = { id: string; capturedAt?: string };

export type AnnotationProposal = { replacement: string; note?: string };

export type Annotation = {
  id: string;
  documentId: string;
  revisionId: string;
  tool: AnnotationTool;
  anchor: AnnotationAnchor;
  body: string;
  color?: string;
  stamp?: string;
  origin: AnnotationOrigin;
  author: string;
  createdAt: string;
  /** Milliseconds since the review session started. */
  offsetMs: number;
  via: AnnotationVia;
  agentRunId?: string;
  severity?: AnnotationSeverity;
  triage: TriageState;
  resolution: ResolutionState;
  proposal?: AnnotationProposal;
  replies: AnnotationReply[];
  history: AnnotationHistoryEntry[];
  /**
   * Set when a person deleted the remark. The record stays in the snapshot so the
   * deletion can be undone; every read path treats it as absent.
   */
  deletedAt?: string;
  deletedBy?: string;
  /**
   * Set when a person accepted the remark with one click: the mark leaves the document,
   * the remark waits in "accepted, will be incorporated" until a revision applies it.
   */
  queuedAt?: string;
  noChange?: true;
};

/** Marker tools: a mark on the text, the remark text is optional. */
export const MARKER_TOOLS: readonly AnnotationTool[] = ["highlight", "underline", "strikethrough"];

/** Tools a person may switch a remark to after it was created. */
export const EDITABLE_TOOLS: readonly AnnotationTool[] = [
  "highlight",
  "underline",
  "strikethrough",
  "comment",
  "note",
  "text-box",
];

/** Named mark colours; any `#rrggbb` value is accepted as well. */
export const MARK_COLORS = ["yellow", "green", "blue", "pink", "orange"] as const;

export function isDeleted(annotation: Annotation): boolean {
  return typeof annotation.deletedAt === "string" && annotation.deletedAt.length > 0;
}

/** The remarks every read path shows: deleted remarks are not part of the review. */
export function liveAnnotations(annotations: readonly Annotation[]): Annotation[] {
  return annotations.filter((annotation) => !isDeleted(annotation));
}

/** True when the annotation may enter an edited revision (OR-H6). */
export function contributesToRevision(annotation: Annotation): boolean {
  return (
    !isDeleted(annotation) &&
    annotation.resolution === "open" &&
    (annotation.triage === "accepted" || annotation.triage === "edited")
  );
}

export function isOpen(annotation: Annotation): boolean {
  return (
    !isDeleted(annotation) && annotation.resolution === "open" && annotation.triage !== "rejected"
  );
}

/** Accepted with one click and still waiting for a revision to incorporate it. */
export function isQueued(annotation: Annotation): boolean {
  return typeof annotation.queuedAt === "string" && contributesToRevision(annotation);
}

/** A mark without any remark: what an accidental click or an aborted dictation leaves. */
export function isEmptyMarker(annotation: Annotation): boolean {
  return (
    !isDeleted(annotation) &&
    MARKER_TOOLS.includes(annotation.tool) &&
    annotation.body.trim().length === 0 &&
    annotation.proposal === undefined &&
    annotation.replies.length === 0
  );
}
