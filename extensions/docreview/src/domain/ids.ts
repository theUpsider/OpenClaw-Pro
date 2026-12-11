import { randomUUID } from "node:crypto";

/** Opaque identifiers. Prefixes keep stored records readable without a lookup table. */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

export function annotationId(): string {
  return newId("ann");
}

export function reviewSessionId(): string {
  return newId("rev");
}

export function replyId(): string {
  return newId("rep");
}
