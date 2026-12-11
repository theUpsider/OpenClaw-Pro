import fs from "node:fs/promises";
import path from "node:path";
import { DocReviewError } from "./errors.js";

export type DocumentFormat = "text" | "markdown" | "latex" | "pdf" | "docx";

const PDF_SIGNATURE = "%PDF-";
const ZIP_SIGNATURES: readonly number[][] = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
];

export function hasPdfSignature(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, PDF_SIGNATURE.length)).toString("latin1") === PDF_SIGNATURE;
}

export function hasZipSignature(bytes: Uint8Array): boolean {
  return ZIP_SIGNATURES.some((signature) =>
    signature.every((byte, index) => bytes[index] === byte),
  );
}

export function hasDocxParts(bytes: Uint8Array): boolean {
  return Buffer.from(bytes).includes("word/document.xml", 0, "latin1");
}

function extensionOf(name: string): string {
  return path.extname(name).toLowerCase();
}

/**
 * The format is decided by the bytes. A file that is *declared* to be a PDF but has no
 * `%PDF-` signature is refused instead of being handed to a viewer.
 */
export function sniffFormat(input: {
  name: string;
  declaredMime?: string;
  bytes: Uint8Array;
}): DocumentFormat {
  const extension = extensionOf(input.name);
  if (hasPdfSignature(input.bytes)) {
    return "pdf";
  }
  if (hasZipSignature(input.bytes)) {
    if (hasDocxParts(input.bytes)) {
      return "docx";
    }
    throw new DocReviewError(
      "unsupported-format",
      "this archive is not a Word document; ODT and other archives are not supported yet",
    );
  }
  if (extension === ".pdf" || input.declaredMime === "application/pdf") {
    throw new DocReviewError(
      "unsupported-format",
      "the file is declared as PDF but does not carry a PDF signature",
    );
  }
  if (input.bytes.includes(0)) {
    throw new DocReviewError(
      "unsupported-format",
      `no reader for ${extension || "this file"}: binaries are limited to PDF and Word documents`,
    );
  }
  if (extension === ".md" || extension === ".markdown") {
    return "markdown";
  }
  if (extension === ".tex" || extension === ".latex") {
    return "latex";
  }
  if (extension === ".txt" || extension === ".text" || extension === "") {
    return "text";
  }
  throw new DocReviewError(
    "unsupported-format",
    `no reader for ${extension}; supported today are .txt, .md, .tex, .pdf and .docx`,
  );
}

export function decodeText(bytes: Uint8Array): string {
  const decoded = Buffer.from(bytes).toString("utf8");
  if (decoded.includes("\uFFFD")) {
    throw new DocReviewError("unsupported-format", "the file is not readable UTF-8 text");
  }
  return decoded;
}

/**
 * Resolves a caller-supplied path and refuses anything that leaves the configured roots.
 * The check runs on the resolved path, so a symlink cannot walk out of a root.
 */
export async function resolveWithinRoots(
  roots: readonly string[],
  candidate: string,
): Promise<string> {
  if (roots.length === 0) {
    throw new DocReviewError(
      "path-outside-roots",
      "no ingestion root is configured; set plugins.entries.docreview.config.fileRoots",
    );
  }
  if (!path.isAbsolute(candidate)) {
    throw new DocReviewError("path-outside-roots", "ingestion needs an absolute path");
  }
  const resolved = await fs.realpath(candidate).catch(() => undefined);
  if (!resolved) {
    throw new DocReviewError("not-found", `${candidate} does not exist`);
  }
  for (const root of roots) {
    const resolvedRoot = await fs.realpath(root).catch(() => undefined);
    if (!resolvedRoot) {
      continue;
    }
    if (resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
      return resolved;
    }
  }
  throw new DocReviewError(
    "path-outside-roots",
    `${candidate} is outside the configured ingestion roots`,
  );
}
