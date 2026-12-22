// OpenReview -> Workboard: the reviewer's result reaches the card that asked for the review.
// OpenReview owns the durable outbox and retries; this module books one result on one card
// and is safe to repeat: the comment and the attachment carry the delivery id, so a retry
// after a crash finds them and writes nothing twice. It never sets a card to done; it only
// moves a blocked card back to ready when that card waited for nothing but this review.
import type { WorkboardCard } from "@openclaw/workboard-contract";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { MAX_ATTACHMENT_BYTES } from "./store-constants.js";
import type { WorkboardStore } from "./store.js";

const ASK_LABELS = new Set(["decision", "waiting", "freigabe"]);
const MAX_CONTEXT_CARDS = 200;

/** OpenReview's view of a card: enough to tell a technical attachment from a question. */
export type OpenReviewCardContext = {
  status: string;
  title: string;
  ask?: string;
  archived: boolean;
  asks: boolean;
  reviewRequests: { documentId: string; status: string; requestedBy?: string }[];
};

function asksOperator(card: WorkboardCard): boolean {
  const automation = card.metadata?.automation;
  return (
    Boolean(normalizeOptionalString(automation?.ask)) ||
    Boolean(automation?.askKind) ||
    (automation?.decisionOptions?.length ?? 0) > 0 ||
    card.labels.some((label) => ASK_LABELS.has(label))
  );
}

export function openReviewCardContext(card: WorkboardCard): OpenReviewCardContext {
  const ask = normalizeOptionalString(card.metadata?.automation?.ask);
  return {
    status: card.status,
    title: card.title,
    ...(ask ? { ask } : {}),
    archived: card.metadata?.archivedAt !== undefined,
    asks: asksOperator(card),
    reviewRequests: (card.metadata?.reviewRequests ?? []).map((request) => {
      const entry: OpenReviewCardContext["reviewRequests"][number] = {
        documentId: request.documentId,
        status: request.status,
      };
      if (request.requestedBy) {
        entry.requestedBy = request.requestedBy;
      }
      return entry;
    }),
  };
}

export async function readOpenReviewCardContexts(
  store: Pick<WorkboardStore, "get">,
  input: Record<string, unknown>,
): Promise<{ cards: Record<string, OpenReviewCardContext> }> {
  const raw = Array.isArray(input.cardIds) ? input.cardIds : [];
  const ids = [
    ...new Set(raw.filter((id): id is string => typeof id === "string" && id.trim().length > 0)),
  ];
  if (ids.length > MAX_CONTEXT_CARDS) {
    throw new Error(`at most ${MAX_CONTEXT_CARDS} card ids per request.`);
  }
  const cards: Record<string, OpenReviewCardContext> = {};
  for (const id of ids) {
    const card = await store.get(id.trim());
    if (card) {
      cards[id] = openReviewCardContext(card);
    }
  }
  return { cards };
}

export const OPENREVIEW_FEEDBACK_OUTCOMES = ["accepted", "returned", "reopened"] as const;
export type OpenReviewFeedbackOutcome = (typeof OPENREVIEW_FEEDBACK_OUTCOMES)[number];

export type OpenReviewFeedbackInput = {
  cardId: string;
  documentId: string;
  deliveryId: string;
  outcome: OpenReviewFeedbackOutcome;
  body: string;
  attachment?: { fileName: string; mimeType?: string; contentBase64: string };
  link?: string;
  /** The same document in other formats, decided together: their requests settle too. */
  alsoDocumentIds?: string[];
};

export type OpenReviewFeedbackResult = {
  cardId: string;
  commentId: string;
  comment: "created" | "existing";
  attachment: "created" | "existing" | "too-large" | "none";
  reviewRequest: "done" | "open" | "unchanged" | "none";
  moved?: { from: string; to: string };
  /** Whom to wake: the card's watcher, otherwise its session. */
  wakeSessionKey?: string;
  agentId?: string;
  status: string;
};

function text(input: Record<string, unknown>, field: string, max: number): string {
  const value = normalizeOptionalString(input[field]);
  if (!value) {
    throw new Error(`${field} is required.`);
  }
  if (value.length > max) {
    throw new Error(`${field} exceeds ${max} characters.`);
  }
  return value;
}

export function readOpenReviewFeedbackInput(
  input: Record<string, unknown>,
): OpenReviewFeedbackInput {
  const outcome = input.outcome;
  if (
    typeof outcome !== "string" ||
    !(OPENREVIEW_FEEDBACK_OUTCOMES as readonly string[]).includes(outcome)
  ) {
    throw new Error(`outcome must be one of: ${OPENREVIEW_FEEDBACK_OUTCOMES.join(", ")}.`);
  }
  const deliveryId = text(input, "deliveryId", 120);
  if (!/^[A-Za-z0-9_-]+$/u.test(deliveryId)) {
    throw new Error("deliveryId must be a plain token.");
  }
  const attachment = isRecord(input.attachment) ? input.attachment : undefined;
  const link = normalizeOptionalString(input.link);
  return {
    cardId: text(input, "cardId", 160),
    documentId: text(input, "documentId", 160),
    deliveryId,
    outcome: outcome as OpenReviewFeedbackOutcome,
    body: text(input, "body", 1800),
    ...(attachment
      ? {
          attachment: {
            fileName: text(attachment, "fileName", 240),
            contentBase64: text(attachment, "contentBase64", Number.MAX_SAFE_INTEGER),
            ...(normalizeOptionalString(attachment.mimeType)
              ? { mimeType: normalizeOptionalString(attachment.mimeType) }
              : {}),
          },
        }
      : {}),
    ...(link ? { link } : {}),
    ...(Array.isArray(input.alsoDocumentIds)
      ? {
          alsoDocumentIds: input.alsoDocumentIds
            .filter(
              (id): id is string => typeof id === "string" && id.length > 0 && id.length <= 160,
            )
            .slice(0, 10),
        }
      : {}),
  };
}

/** The comment id one delivery writes; stable across retries and restarts. */
export function openReviewFeedbackCommentId(deliveryId: string): string {
  return `openreview-${deliveryId}`;
}

/**
 * A blocked card that waited for nothing but review: no open review request left, no
 * decision or question for the operator, and no unfinished card it is blocked by.
 */
async function waitsOnlyForReview(
  store: Pick<WorkboardStore, "get">,
  card: WorkboardCard,
): Promise<boolean> {
  if (card.status !== "blocked" || asksOperatorBeyondReview(card)) {
    return false;
  }
  if ((card.metadata?.reviewRequests ?? []).some((request) => request.status === "open")) {
    return false;
  }
  for (const link of card.metadata?.links ?? []) {
    if (link.type !== "blocked_by" || !link.targetCardId) {
      continue;
    }
    const blocker = await store.get(link.targetCardId);
    if (blocker && blocker.status !== "done") {
      return false;
    }
  }
  return true;
}

/** A decision picker or an input question waits on the operator, not on the review. */
function asksOperatorBeyondReview(card: WorkboardCard): boolean {
  const automation = card.metadata?.automation;
  return (
    (automation?.decisionOptions?.length ?? 0) > 0 ||
    card.labels.includes("decision") ||
    automation?.askKind === "input"
  );
}

const FEEDBACK_MOVER = {
  mover: { kind: "agent" as const, agentId: "docreview", viaPluginEvent: true },
};

/** Books one OpenReview result on its card. Repeating it with the same delivery id is a no-op. */
export async function applyOpenReviewFeedback(
  store: WorkboardStore,
  input: OpenReviewFeedbackInput,
): Promise<OpenReviewFeedbackResult> {
  const commentId = openReviewFeedbackCommentId(input.deliveryId);
  const marker = `openreview:${input.deliveryId}`;
  let card = await store.get(input.cardId);
  if (!card) {
    throw new Error(`card not found: ${input.cardId}`);
  }
  let attachment: OpenReviewFeedbackResult["attachment"] = "none";
  if (input.attachment) {
    if (card.metadata?.attachments?.some((entry) => entry.note === marker)) {
      attachment = "existing";
    } else if (Buffer.byteLength(input.attachment.contentBase64, "base64") > MAX_ATTACHMENT_BYTES) {
      attachment = "too-large";
    } else {
      card = await store.addAttachment(card.id, {
        fileName: input.attachment.fileName,
        contentBase64: input.attachment.contentBase64,
        ...(input.attachment.mimeType ? { mimeType: input.attachment.mimeType } : {}),
        note: marker,
      });
      attachment = "created";
      // The new version belongs to the reviewed document: no second review entry for it.
      const added = card.metadata?.attachments?.find((entry) => entry.note === marker);
      if (added) {
        await store.setAttachmentReview(card.id, added.id, {
          state: "ingested",
          documentId: input.documentId,
          ...(input.link ? { link: input.link } : {}),
        });
      }
    }
  }
  let comment: OpenReviewFeedbackResult["comment"] = "existing";
  if (!card.metadata?.comments?.some((entry) => entry.id === commentId)) {
    const suffix =
      attachment === "too-large"
        ? "\n(Neue Fassung zu gross fuer einen Anhang; Pfad siehe Nachricht an den Ersteller.)"
        : "";
    card = await store.addComment(card.id, { body: `${input.body}${suffix}` }, undefined, {
      commentId,
    });
    comment = "created";
  }
  let reviewRequest: OpenReviewFeedbackResult["reviewRequest"] = "none";
  const status = input.outcome === "reopened" ? "open" : "done";
  for (const documentId of [input.documentId, ...(input.alsoDocumentIds ?? [])]) {
    if (!card.metadata?.reviewRequests?.some((entry) => entry.documentId === documentId)) {
      continue;
    }
    const resolved = await store.resolveReviewRequest(card.id, { documentId, status });
    card = resolved.card;
    if (documentId === input.documentId) {
      reviewRequest = resolved.changed ? status : "unchanged";
    }
  }
  let moved: OpenReviewFeedbackResult["moved"];
  // Only a card that asked for this review is unblocked; a blocker without a matching
  // review request is somebody else's question.
  if (
    input.outcome !== "reopened" &&
    reviewRequest !== "none" &&
    (await waitsOnlyForReview(store, card))
  ) {
    const from = card.status;
    card = await store.move(card.id, "ready", undefined, undefined, FEEDBACK_MOVER);
    moved = { from, to: card.status };
  }
  const wakeSessionKey =
    normalizeOptionalString(card.metadata?.automation?.wakeSessionKey) ??
    normalizeOptionalString(card.sessionKey);
  return {
    cardId: card.id,
    commentId,
    comment,
    attachment,
    reviewRequest,
    ...(moved ? { moved } : {}),
    ...(wakeSessionKey ? { wakeSessionKey } : {}),
    ...(card.agentId ? { agentId: card.agentId } : {}),
    status: card.status,
  };
}
