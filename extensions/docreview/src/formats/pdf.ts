import { PDFDocument } from "pdf-lib";
import type { Annotation, AnnotationTool } from "../domain/model.js";
import { DocReviewError } from "../errors.js";

/**
 * PDF write-back as an annotated copy. The original bytes are never edited in place:
 * pdf-lib loads the document and writes a new file that carries the annotations.
 * A remark the writer cannot place (a page that does not exist, an anchor without a
 * page rectangle) is reported as skipped, never dropped. A PDF the reader cannot parse
 * is refused with a named reason instead of being written as a damaged copy.
 */
const COMMENT_TOOLS = new Set<AnnotationTool>(["note", "comment", "text-box", "stamp"]);

const COLOR_BY_TOOL: Record<string, [number, number, number]> = {
  highlight: [1, 0.92, 0.23],
  underline: [0.16, 0.47, 1],
  strikethrough: [0.86, 0.19, 0.19],
};

export type PdfApplyResult = {
  bytes: Uint8Array;
  applied: string[];
  skipped: { annotationId: string; reason: string }[];
};

export type PdfApplyOptions = { author: string; dateIso: string };

function toPdfDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/u.exec(iso);
  return match
    ? "D:" + match[1] + match[2] + match[3] + match[4] + match[5] + match[6] + "Z"
    : "D:" + iso;
}

function rgbFor(tool: AnnotationTool): [number, number, number] {
  return COLOR_BY_TOOL[tool] ?? [1, 0.85, 0.2];
}

function namedRefusal(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (/encrypt/iu.test(message)) {
    return "the PDF is encrypted; an annotated copy is refused rather than written as a damaged file";
  }
  if (/password/iu.test(message)) {
    return "the PDF is password protected; an annotated copy is refused";
  }
  return undefined;
}

function refusal(error: unknown, fallback: string): DocReviewError {
  if (error instanceof DocReviewError) {
    return error;
  }
  return new DocReviewError("unsupported-format", namedRefusal(error) ?? fallback);
}

export async function annotatePdf(
  bytes: Uint8Array,
  annotations: readonly Annotation[],
  opts: PdfApplyOptions,
): Promise<PdfApplyResult> {
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    // pdf-lib parses the page tree lazily; a damaged body only fails here, so touch it
    // before the loop and turn that into a named refusal.
    const pageCount = pdf.getPageCount();
    const context = pdf.context;
    const applied: string[] = [];
    const skipped: { annotationId: string; reason: string }[] = [];
    const pdfDate = toPdfDate(opts.dateIso);
    for (const annotation of annotations) {
      const anchor = annotation.anchor;
      if (anchor.kind !== "pdf-rect") {
        skipped.push({
          annotationId: annotation.id,
          reason: "a " + anchor.kind + " anchor carries no page rectangle to draw",
        });
        continue;
      }
      if (!Number.isInteger(anchor.page) || anchor.page < 1 || anchor.page > pageCount) {
        skipped.push({
          annotationId: annotation.id,
          reason: "the document has no page " + anchor.page,
        });
        continue;
      }
      const page = pdf.getPage(anchor.page - 1);
      const { x, y, width, height } = anchor.rect;
      const color = rgbFor(annotation.tool);
      const contents = (annotation.body || annotation.proposal?.replacement || "").slice(0, 4000);
      const quadPoints =
        annotation.tool === "highlight" && anchor.quadPoints?.length === 8
          ? anchor.quadPoints
          : undefined;
      const subtype = COMMENT_TOOLS.has(annotation.tool)
        ? "Text"
        : quadPoints
          ? "Highlight"
          : "Square";
      const reference = context.register(
        context.obj({
          Type: "Annot",
          Subtype: subtype,
          Rect: [x, y, x + width, y + height],
          C: color,
          T: annotation.author,
          Subj: annotation.tool,
          M: pdfDate,
          F: 4,
          NM: annotation.id,
          ...(contents.length > 0 ? { Contents: contents } : {}),
          ...(subtype === "Text" ? { Name: "Comment" } : {}),
          ...(quadPoints ? { QuadPoints: quadPoints, CA: 1 } : {}),
        }),
      );
      page.node.addAnnot(reference);
      applied.push(annotation.id);
    }
    if (applied.length === 0) {
      return { bytes, applied, skipped };
    }
    const out = await pdf.save({ useObjectStreams: false });
    return { bytes: out, applied, skipped };
  } catch (error) {
    throw refusal(error, "the annotated PDF copy could not be written");
  }
}
