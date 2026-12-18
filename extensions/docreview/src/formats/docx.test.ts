import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import type { Annotation, AnnotationAnchor, AnnotationTool } from "../domain/model.js";
import { applyDocxAnnotations, DOCX_COMMENTS_PART, extractDocxText, readDocxPart } from "./docx.js";

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const DOCUMENT_PART = "word/document.xml";

function documentXml(body: string): string {
  return XML_DECL + '<w:document xmlns:w="' + W_NS + '"><w:body>' + body + "</w:body></w:document>";
}

async function docxBytes(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    XML_DECL +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    XML_DECL +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    DOCUMENT_PART,
    documentXml(
      '<w:p><w:r><w:t xml:space="preserve">Der Vertrag </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>laeuft</w:t></w:r><w:r><w:t xml:space="preserve"> bis Dezember.</w:t></w:r></w:p>' +
        "<w:p><w:r><w:t>Zweiter Absatz hier.</w:t></w:r></w:p>",
    ),
  );
  zip.file(
    "word/_rels/document.xml.rels",
    XML_DECL +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
  );
  return zip.generateAsync({ type: "uint8array" });
}

function annotation(input: {
  id: string;
  tool: AnnotationTool;
  anchor: AnnotationAnchor;
  body?: string;
  replacement?: string;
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
    ...(input.replacement === undefined ? {} : { proposal: { replacement: input.replacement } }),
  };
}

function officeRange(start: number, end: number): AnnotationAnchor {
  return { kind: "office-range", part: DOCUMENT_PART, start, end, fileSha256: "sha-test" };
}

describe("docx extraction", () => {
  it("extracts paragraph text with run offsets", async () => {
    const text = await extractDocxText(await docxBytes());
    expect(text.text).toBe("Der Vertrag laeuft bis Dezember.\nZweiter Absatz hier.\n");
    expect(text.paragraphs).toHaveLength(2);
    expect(text.runs).toHaveLength(4);
    expect(text.runs[1]?.segments[0]?.text).toBe("laeuft");
  });
});

describe("docx write-back", () => {
  const options = { author: "OpenReview", date: "2026-12-11T10:00:00Z" };

  it("writes an accepted change as a tracked deletion plus insertion", async () => {
    const bytes = await docxBytes();
    const result = await applyDocxAnnotations(
      bytes,
      [
        annotation({
          id: "a1",
          tool: "comment",
          anchor: officeRange(12, 18),
          replacement: "endet",
        }),
      ],
      options,
    );
    expect(result.applied).toEqual(["a1"]);
    const xml = await readDocxPart(result.bytes, DOCUMENT_PART);
    expect(xml).toContain("<w:del ");
    expect(xml).toContain('<w:delText xml:space="preserve">laeuft</w:delText>');
    expect(xml).toContain("<w:ins ");
    expect(xml).toContain(">endet</w:t>");
    expect(xml).toContain('w:author="OpenReview"');
  });

  it("attaches a Word comment with content type and relationship", async () => {
    const result = await applyDocxAnnotations(
      await docxBytes(),
      [
        annotation({
          id: "a2",
          tool: "comment",
          anchor: officeRange(12, 18),
          body: "Bitte pruefen",
        }),
      ],
      options,
    );
    expect(result.comments).toBe(1);
    const xml = await readDocxPart(result.bytes, DOCUMENT_PART);
    expect(xml).toContain("<w:commentRangeStart");
    expect(xml).toContain("<w:commentRangeEnd");
    expect(xml).toContain("<w:commentReference");
    const comments = await readDocxPart(result.bytes, DOCX_COMMENTS_PART);
    expect(comments).toContain("<w:comment ");
    expect(comments).toContain("Bitte pruefen");
    const types = await readDocxPart(result.bytes, "[Content_Types].xml");
    expect(types).toContain('PartName="/word/comments.xml"');
    const rels = await readDocxPart(result.bytes, "word/_rels/document.xml.rels");
    expect(rels).toContain("relationships/comments");
  });

  it("applies run formatting for the wave-one markup tools", async () => {
    const result = await applyDocxAnnotations(
      await docxBytes(),
      [annotation({ id: "a3", tool: "highlight", anchor: officeRange(12, 18) })],
      options,
    );
    const xml = await readDocxPart(result.bytes, DOCUMENT_PART);
    expect(xml).toContain('<w:highlight w:val="yellow"/>');
    expect(xml).toContain("<w:b/><w:highlight");
  });

  it("skips a remark it cannot place and leaves the file untouched", async () => {
    const bytes = await docxBytes();
    const result = await applyDocxAnnotations(
      bytes,
      [
        annotation({
          id: "a4",
          tool: "highlight",
          anchor: { kind: "pdf-rect", page: 1, rect: { x: 1, y: 1, width: 5, height: 5 } },
        }),
        annotation({ id: "a5", tool: "highlight", anchor: officeRange(0, 9999) }),
      ],
      options,
    );
    expect(result.applied).toEqual([]);
    expect(result.skipped.map((entry) => entry.annotationId).toSorted()).toEqual(["a4", "a5"]);
    expect(Buffer.from(result.bytes).equals(Buffer.from(bytes))).toBe(true);
  });
});
