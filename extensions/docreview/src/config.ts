import { DocReviewError } from "./errors.js";
import { asRecord } from "./json.js";

export type DocReviewConfig = {
  dataDir?: string;
  fileRoots: string[];
  defaultAuthor: string;
  preAnnotationRequired: boolean;
};

export const DEFAULT_AUTHOR = "operator";

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DocReviewError("invalid-input", `${field} must be a non-empty string`);
  }
  return value;
}

/** Reads `plugins.entries.docreview.config` without trusting its shape. */
/**
 * One schema for both the entry and the manifest properties: the runtime parse and
 * the documented config describe the same keys, so the entry schema cannot drift.
 */
export const docReviewConfigSchema = { parse: parseDocReviewConfig };

export function parseDocReviewConfig(raw: unknown): DocReviewConfig {
  if (raw === undefined || raw === null) {
    return { fileRoots: [], defaultAuthor: DEFAULT_AUTHOR, preAnnotationRequired: true };
  }
  const record = asRecord(raw);
  if (!record) {
    throw new DocReviewError("invalid-input", "the OpenReview configuration must be an object");
  }
  const fileRoots: string[] = [];
  const roots = record.fileRoots;
  if (roots !== undefined && roots !== null) {
    if (!Array.isArray(roots)) {
      throw new DocReviewError("invalid-input", "fileRoots must be a list of absolute paths");
    }
    for (const root of roots) {
      if (typeof root !== "string" || root.trim().length === 0) {
        throw new DocReviewError("invalid-input", "fileRoots must be a list of absolute paths");
      }
      fileRoots.push(root);
    }
  }
  const preAnnotationRequired = record.preAnnotationRequired;
  return {
    dataDir: optionalString(record.dataDir, "dataDir"),
    fileRoots,
    defaultAuthor: optionalString(record.defaultAuthor, "defaultAuthor") ?? DEFAULT_AUTHOR,
    preAnnotationRequired:
      preAnnotationRequired === undefined ? true : preAnnotationRequired === true,
  };
}
