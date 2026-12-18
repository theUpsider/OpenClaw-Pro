import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { Annotation, AnnotationAnchor, AnnotationTool } from "../domain/model.js";
import { annotatePdf } from "./pdf.js";

async function pdfBytes(pages = 2): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  for (let index = 0; index < pages; index += 1) {
    document.addPage([300, 400]);
  }
  return document.save();
}

function annotation(input: {
  id: string;
  tool: AnnotationTool;
  anchor: AnnotationAnchor;
  body?: string;
}): Annotation {
  return {
    id: input.id,
    documentId: "doc_test",
    revisionId: "rev_original_test",
    tool: input.tool,
    anchor: input.anchor,
    body: input.body ?? "",
    origin: "human",
    author: "tester",
    createdAt: "2026-12-11T10:00:00.000Z",
    offsetMs: 0,
    via: "ui",
    triage: "accepted",
    resolution: "open",
    replies: [],
    history: [],
  };
}

function rectAnchor(page: number): AnnotationAnchor {
  return { kind: "pdf-rect", page, rect: { x: 10, y: 20, width: 60, height: 24 } };
}

const options = { author: "OpenReview", dateIso: "2026-12-11T10:00:00Z" };

describe("annotated PDF copy", () => {
  it("adds the annotation to the addressed page and keeps the document readable", async () => {
    const bytes = await pdfBytes(2);
    const result = await annotatePdf(
      bytes,
      [
        annotation({ id: "p1", tool: "highlight", anchor: rectAnchor(1) }),
        annotation({ id: "p2", tool: "comment", anchor: rectAnchor(2), body: "Bitte pruefen" }),
      ],
      options,
    );
    expect(result.applied).toEqual(["p1", "p2"]);
    const reloaded = await PDFDocument.load(result.bytes);
    expect(reloaded.getPageCount()).toBe(2);
    expect(reloaded.getPage(0).node.Annots()?.size() ?? 0).toBe(1);
    expect(reloaded.getPage(1).node.Annots()?.size() ?? 0).toBe(1);
  });

  it("refuses to place an annotation on a page that does not exist", async () => {
    const bytes = await pdfBytes(1);
    const result = await annotatePdf(
      bytes,
      [annotation({ id: "p3", tool: "highlight", anchor: rectAnchor(9) })],
      options,
    );
    expect(result.applied).toEqual([]);
    expect(result.skipped[0]?.reason).toContain("no page 9");
    expect(Buffer.from(result.bytes).equals(Buffer.from(bytes))).toBe(true);
  });

  it("ignores anchors that carry no page rectangle", async () => {
    const bytes = await pdfBytes(1);
    const result = await annotatePdf(
      bytes,
      [
        annotation({
          id: "p4",
          tool: "highlight",
          anchor: { kind: "text-quote", quote: "x", fileSha256: "sha" },
        }),
      ],
      options,
    );
    expect(result.applied).toEqual([]);
    expect(result.skipped[0]?.reason).toContain("page rectangle");
  });
});
