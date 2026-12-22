import type { DocumentRecord } from "./store.js";

/** What OpenReview needs to know about a Workboard card a document came from. */
export type CardFacts = {
  status: string;
  archived: boolean;
  /** The card asks the reviewer something (ask, askKind, decision options or labels). */
  asks: boolean;
  /** Review requests on the card; `requestedBy` other than "workboard" was asked for explicitly. */
  reviewRequests: { documentId: string; status: string; requestedBy?: string }[];
};

/** Reads card facts for the given card ids; unknown ids are absent from the map. */
export type CardFactsPort = (cardIds: readonly string[]) => Promise<Map<string, CardFacts>>;

const AUTOSYNC_PREFIXES = ["workboard-attachment:", "workboard-artifact:", "workboard-reference:"];

/** Every source is the Workboard's automatic attachment sync (rule of 2026-12-14). */
export function isWorkboardAutosync(document: DocumentRecord): boolean {
  return (
    document.sources.length > 0 &&
    document.sources.every((source) =>
      AUTOSYNC_PREFIXES.some((prefix) => source.reference.startsWith(prefix)),
    )
  );
}

/**
 * A technical attachment: synced automatically from a card that asks the reviewer nothing.
 * `false` when the document is not an automatic attachment at all, `undefined` when the
 * card is unknown (then it is shown like any other document), `true` otherwise.
 */
export function isTechnicalAttachment(
  document: DocumentRecord,
  card: CardFacts | undefined,
): boolean | undefined {
  if (!isWorkboardAutosync(document)) {
    return false;
  }
  if (!card) {
    return undefined;
  }
  const explicit = card.reviewRequests.some(
    (request) =>
      request.documentId === document.id &&
      request.requestedBy !== undefined &&
      request.requestedBy !== "workboard",
  );
  return !card.asks && !explicit;
}
