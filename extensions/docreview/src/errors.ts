/** Error codes the review surface reports instead of a silent no-op. */
export type DocReviewErrorCode =
  | "invalid-input"
  | "unsupported-format"
  | "path-outside-roots"
  | "not-found"
  | "anchor-missing"
  | "unsupported-archive"
  | "confirmation-required";

export class DocReviewError extends Error {
  readonly code: DocReviewErrorCode;

  constructor(code: DocReviewErrorCode, message: string) {
    super(message);
    this.name = "DocReviewError";
    this.code = code;
  }
}

export function docReviewErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "OpenReview request failed";
}
