import JSZip from "jszip";
import { SaxesParser, type SaxesTagPlain } from "saxes";
import { expect, it } from "vitest";
import type { Annotation } from "../domain/model.js";
import { docxPreview } from "./docx-preview.js";
import {
  applyDocxAnnotations,
  DOCX_COMMENTS_PART,
  DOCX_DOCUMENT_PART,
  extractDocxText,
  extractFromXml,
  readDocxPart,
} from "./docx.js";

const opts = { author: "Reviewer", date: "2026-12-21T00:00:00Z" };
const rels = "word/_rels/document.xml.rels";
const types = "[Content_Types].xml";
const commentsType = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml";
const commentsRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";

function xmlTags(xml: string) {
  const tags: SaxesTagPlain[] = [];
  const parser = new SaxesParser();
  parser.on("opentag", (tag) => tags.push(tag));
  parser.write(xml).close();
  return tags;
}

function word(body: string) {
  return `<w:document><w:body>${body}</w:body></w:document>`;
}

async function archive(body: string, comments?: string) {
  const zip = new JSZip();
  zip.file(DOCX_DOCUMENT_PART, word(body));
  zip.file(rels, "<Relationships></Relationships>");
  if (comments) {
    zip.file(DOCX_COMMENTS_PART, `<w:comments>${comments}</w:comments>`);
  }
  return zip.generateAsync({ type: "uint8array" });
}

function mark(
  id: string,
  start: number,
  end: number,
  tool: Annotation["tool"] = "comment",
  replacement?: string,
): Annotation {
  return {
    id,
    documentId: "doc",
    revisionId: "rev",
    tool,
    anchor: { kind: "office-range", part: DOCX_DOCUMENT_PART, start, end, fileSha256: "test" },
    body: id,
    origin: "human",
    author: opts.author,
    createdAt: opts.date,
    offsetMs: 0,
    via: "ui",
    triage: "accepted",
    resolution: "open",
    replies: [],
    history: [],
    ...(replacement === undefined ? {} : { proposal: { replacement } }),
  };
}

it.each(["comment", "revision"])(
  "keeps unique Word IDs across rounds starting with a %s",
  async (first) => {
    const comment = mark("note", 0, 1);
    const revision = mark("change", 1, 2, "comment", "B");
    const rounds = first === "comment" ? [[comment], [revision]] : [[revision], [comment]];
    rounds.push([mark("change2", 2, 3, "comment", "C"), mark("note2", 3, 4)]);
    let bytes = await archive(
      "<w:p><w:bookmarkStart w:id='1' w:name='keep'/><w:r><w:t>abcd</w:t></w:r><w:bookmarkEnd w:id='1'/></w:p>",
      '<w:comment w:id="2"><w:p><w:moveTo w:id="3"/></w:p></w:comment>',
    );
    for (const batch of rounds) {
      const result = await applyDocxAnnotations(bytes, batch, opts);
      expect(result.applied).toEqual(batch.map((item) => item.id));
      bytes = result.bytes;
    }
    const doc = await readDocxPart(bytes, DOCX_DOCUMENT_PART);
    const notes = await readDocxPart(bytes, DOCX_COMMENTS_PART);
    const comments = Array.from(notes.matchAll(/<w:comment w:id="(\d+)"/gu), (match) => match[1]);
    const changes = Array.from(doc.matchAll(/<w:(?:del|ins) w:id="(\d+)"/gu), (match) => match[1]);
    expect(comments).toHaveLength(3);
    expect(changes).toHaveLength(4);
    expect(new Set(["1", "3", ...comments, ...changes]).size).toBe(9);
    for (const id of comments.slice(1)) {
      for (const name of ["commentRangeStart", "commentRangeEnd", "commentReference"]) {
        expect(doc).toContain(`<w:${name} w:id="${id}"/>`);
      }
    }
    expect((await extractDocxText(bytes)).text).toBe("aBCd\n");
  },
);

it("keeps empty attributed paragraphs and ignores empty runs and text before write-back", async () => {
  const body =
    '<w:p w:rsidR="01" /><w:p><w:r w:rsidR="02"/><w:r><w:t xml:space="preserve" /></w:r><w:r><w:t>Tail</w:t></w:r></w:p>';
  const bytes = await archive(body);
  const { text, paragraphs } = await extractDocxText(bytes);
  expect(text).toBe("\nTail\n");
  expect(paragraphs).toEqual([
    { index: 0, start: 0, end: 0 },
    { index: 1, start: 1, end: 5 },
  ]);
  expect(await docxPreview(new JSZip(), word(body), text)).toMatchObject([
    { tag: "p", children: [] },
    { tag: "p" },
  ]);
  const result = await applyDocxAnnotations(bytes, [mark("edit", 1, 5, "comment", "Done")], opts);
  expect((await extractDocxText(result.bytes)).text).toBe("\nDone\n");
});

it.each(["<w:rPr />", "<w:rPr/>"])("writes direct formatting into %s", async (props) => {
  const bytes = await archive(`<w:p><w:r>${props}<w:t>A</w:t></w:r></w:p>`);
  const result = await applyDocxAnnotations(bytes, [mark("line", 0, 1, "underline")], opts);
  expect(result.applied).toEqual(["line"]);
  const doc = await readDocxPart(result.bytes, DOCX_DOCUMENT_PART);
  expect(xmlTags(doc).filter((tag) => tag.name === "w:u")).toHaveLength(1);
  expect(doc).toContain('<w:u w:val="single"/></w:rPr>');
});

it("adds direct properties before rPrChange without reading or rewriting its history", async () => {
  const history =
    '<w:rPrChange w:id="7" w:author="Prior"><w:rPr><w:highlight w:val="red"/></w:rPr></w:rPrChange>';
  const bytes = await archive(`<w:p><w:r><w:rPr><w:b/>${history}</w:rPr><w:t>A</w:t></w:r></w:p>`);
  const result = await applyDocxAnnotations(
    bytes,
    [mark("color", 0, 1, "highlight"), mark("line", 0, 1, "underline")],
    opts,
  );
  const doc = await readDocxPart(result.bytes, DOCX_DOCUMENT_PART);
  expect(xmlTags(doc).filter((tag) => tag.name === "w:highlight")).toHaveLength(2);
  expect(doc).toContain(
    `<w:rPr><w:b/><w:highlight w:val="yellow"/><w:u w:val="single"/>${history}</w:rPr>`,
  );
});

function historyXml(id: string) {
  return `<w:rPrChange w:author="Prior" w:id = '${id}'><w:rPr><w:i/></w:rPr></w:rPrChange>`;
}

async function editWithHistory(marks: Annotation[], fragments: number) {
  const bytes = await archive(
    `<w:p><w:r><w:rPr><w:b/>${historyXml("7")}</w:rPr><w:t>AB</w:t></w:r></w:p>`,
    '<w:comment w:id="1"/>',
  );
  const result = await applyDocxAnnotations(bytes, marks, opts);
  expect(result.applied).toEqual(marks.map((item) => item.id));
  const doc = await readDocxPart(result.bytes, DOCX_DOCUMENT_PART);
  const tags = xmlTags(doc);
  const changes = tags.filter((tag) => tag.name === "w:rPrChange");
  expect(changes).toHaveLength(fragments);
  const ids = tags
    .filter((tag) => ["w:rPrChange", "w:del", "w:ins", "w:commentRangeStart"].includes(tag.name))
    .map((tag) => tag.attributes["w:id"]);
  expect(new Set(["1", ...ids]).size).toBe(ids.length + 1);
  const histories = changes.map(({ attributes }) => {
    const id = attributes["w:id"] ?? "";
    expect(id).toMatch(/^\d+$/u);
    return historyXml(id);
  });
  expect(histories[0]).toBe(historyXml("7"));
  return { doc, histories };
}

it.each(["comment", "underline"] as const)(
  "keeps distinct formatting histories on both sides of a partial %s",
  async (tool) => {
    const { doc, histories } = await editWithHistory([mark("part", 0, 1, tool)], 2);
    const line = tool === "underline" ? '<w:u w:val="single"/>' : "";
    expect(doc).toContain(
      `<w:rPr><w:b/>${line}${histories[0]}</w:rPr><w:t xml:space="preserve">A</w:t>`,
    );
    expect(doc).toContain(`<w:rPr><w:b/>${histories[1]}</w:rPr><w:t xml:space="preserve">B</w:t>`);
  },
);

it.each([
  [0, 2, "AB"],
  [0, 1, "A"],
  [1, 2, "B"],
] as const)(
  "keeps history on original text when replacing [%i, %i)",
  async (start, end, deleted) => {
    const { doc, histories } = await editWithHistory(
      [mark("edit", start, end, "comment", "X"), mark("line", start, end, "underline")],
      deleted === "AB" ? 1 : 2,
    );
    const direct = '<w:b/><w:u w:val="single"/>';
    expect(doc).toContain(
      `<w:rPr>${direct}${histories[start]}</w:rPr><w:delText xml:space="preserve">${deleted}</w:delText>`,
    );
    expect(doc).toContain(
      `<w:r><w:rPr>${direct}</w:rPr><w:t xml:space="preserve">X</w:t></w:r></w:ins>`,
    );
    if (deleted !== "AB") {
      expect(doc).toContain(
        `<w:rPr><w:b/>${histories[1 - start]}</w:rPr><w:t xml:space="preserve">${start ? "A" : "B"}</w:t>`,
      );
    }
  },
);

async function commentParts(relationships: string, contentTypes: string) {
  const zip = new JSZip();
  zip.file(DOCX_DOCUMENT_PART, word("<w:p><w:r><w:t>A</w:t></w:r></w:p>"));
  zip.file(rels, relationships);
  zip.file(types, contentTypes);
  const result = await applyDocxAnnotations(
    await zip.generateAsync({ type: "uint8array" }),
    [mark("note", 0, 1)],
    opts,
  );
  expect(result.applied).toEqual(["note"]);
  return {
    relationships: await readDocxPart(result.bytes, rels),
    contentTypes: await readDocxPart(result.bytes, types),
  };
}

it("attaches comments inside both self-closing package roots and preserves their attributes", async () => {
  const ns = "http://schemas.openxmlformats.org/package/2006";
  const { relationships, contentTypes } = await commentParts(
    `<?xml version="1.0"?><Relationships xmlns="${ns}/relationships" />`,
    `<?xml version="1.0"?><Types xmlns='${ns}/content-types'/>`,
  );
  expect(xmlTags(relationships)).toMatchObject([
    { name: "Relationships", attributes: { xmlns: `${ns}/relationships` } },
    { name: "Relationship", attributes: { Id: "rId1", Type: commentsRel, Target: "comments.xml" } },
  ]);
  expect(xmlTags(contentTypes)).toMatchObject([
    { name: "Types", attributes: { xmlns: `${ns}/content-types` } },
    { name: "Override", attributes: { PartName: "/word/comments.xml", ContentType: commentsType } },
  ]);
});

it.each(["'", '"'])("respects relationship IDs and comment overrides quoted with %s", async (q) => {
  const existing = `<Types><Override PartName = ${q}/word/comments.xml${q} ContentType="${commentsType}"/></Types>`;
  const { relationships, contentTypes } = await commentParts(
    `<Relationships><Relationship Id = ${q}rId1${q} Type="urn:image" Target="a.png"/></Relationships>`,
    existing,
  );
  expect(xmlTags(relationships)).toMatchObject([
    { name: "Relationships" },
    { name: "Relationship", attributes: { Id: "rId1", Target: "a.png" } },
    { name: "Relationship", attributes: { Id: "rId2", Type: commentsRel } },
  ]);
  expect(contentTypes).toBe(existing);
});

it.each([
  ["<Other/>", "<Types/>"],
  ["<Relationships/>", "<Types/><Types/>"],
])("rejects unusable comment package roots %s and %s", async (relationships, contentTypes) => {
  await expect(commentParts(relationships, contentTypes)).rejects.toMatchObject({
    code: "unsupported-format",
  });
});

const letters = "abcdefghijklmno";

it("splits intersecting comment and formatting ranges without repeating their shared text", async () => {
  const bytes = await archive(`<w:p><w:r><w:t>${letters}</w:t></w:r></w:p>`);
  const result = await applyDocxAnnotations(
    bytes,
    [mark("note", 0, 10), mark("color", 5, 15, "highlight")],
    opts,
  );
  expect(result.applied).toEqual(["note", "color"]);
  expect((await extractDocxText(result.bytes)).text).toBe(letters + "\n");
  const doc = await readDocxPart(result.bytes, DOCX_DOCUMENT_PART);
  expect(doc).toMatch(
    /commentRangeStart.*>abcde<.*w:highlight.*>fghij<.*commentRangeEnd.*w:highlight.*>klmno</u,
  );
});

it("tracks a replacement once inside crossing comments in the same run", async () => {
  const zip = new JSZip();
  zip.file(DOCX_DOCUMENT_PART, word(`<w:p><w:r><w:t>${letters}</w:t></w:r></w:p>`));
  zip.file(DOCX_COMMENTS_PART, '<w:comments xmlns:w="urn:test" />');
  zip.file(rels, "<Relationships></Relationships>");
  const result = await applyDocxAnnotations(
    await zip.generateAsync({ type: "uint8array" }),
    [mark("left", 0, 10), mark("edit", 3, 12, "comment", "X"), mark("right", 5, 15)],
    opts,
  );
  expect(result.applied).toEqual(["left", "edit", "right"]);
  expect((await extractDocxText(result.bytes)).text).toBe("abcXmno\n");
  const doc = await readDocxPart(result.bytes, DOCX_DOCUMENT_PART);
  const notes = await readDocxPart(result.bytes, DOCX_COMMENTS_PART);
  expect(notes).toMatch(/>left<.*>right</u);
  expect(doc.match(/<w:ins /gu)).toHaveLength(1);
  expect(Array.from(doc.matchAll(/<w:delText[^>]*>([^<]*)</gu), (m) => m[1]).join("")).toBe(
    "defghijkl",
  );
});

it("rejects a conflicting replacement as a whole even when it extends into another run", async () => {
  const bytes = await archive(`<w:p><w:r><w:t>${letters}</w:t></w:r><w:r><w:t>!</w:t></w:r></w:p>`);
  const result = await applyDocxAnnotations(
    bytes,
    [mark("first", 0, 10, "comment", "A"), mark("second", 5, 16, "comment", "B")],
    opts,
  );
  expect(result.skipped).toEqual([
    { annotationId: "second", reason: expect.stringMatching(/overlap/u) },
  ]);
  expect(result.applied).toEqual(["first"]);
  expect((await extractDocxText(result.bytes)).text).toBe("Aklmno!\n");
});

it.each(["w:del", "w:moveFrom"])(
  "excludes the entire %s subtree from text, preview and picture budget but preserves its XML",
  async (tag) => {
    const hidden = `<${tag} w:id="8"><w:r><w:t>Gone</w:t><w:tab/><w:br w:type="page"/><w:drawing><a:blip r:embed="old"/><w:txbxContent><w:p><w:r><w:t>Box</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r></${tag}>`;
    const body = `<w:p><w:r><w:t>A</w:t></w:r>${hidden}<w:ins w:id="9"><w:r><w:t>BC</w:t></w:r></w:ins><w:r><w:drawing><a:blip r:embed="live"/></w:drawing></w:r><w:r><w:t>Tail</w:t></w:r></w:p>`;
    const zip = new JSZip();
    zip.file(
      rels,
      '<Relationships><Relationship Id="old" Type="urn:test/image" Target="media/old.png"/><Relationship Id="live" Type="urn:test/image" Target="media/live.png"/></Relationships>',
    );
    zip.file("word/media/old.png", new Uint8Array(4 * 1024 * 1024 + 1));
    zip.file("word/media/live.png", "ok");
    const xml = word(body);
    const { text } = extractFromXml(xml);
    expect(text).toBe("ABCTail\n");
    expect(await docxPreview(zip, xml, text)).toEqual([
      {
        tag: "p",
        children: [
          { start: 0, end: 1 },
          { start: 1, end: 3 },
          { tag: "img", src: "data:image/png;base64,b2s=", alt: "Embedded picture" },
          { start: 3, end: 7 },
        ],
      },
    ]);
    const result = await applyDocxAnnotations(
      await archive(body),
      [mark("tail", 3, 7, "comment", "End")],
      opts,
    );
    expect(await readDocxPart(result.bytes, DOCX_DOCUMENT_PART)).toContain(hidden);
    expect((await extractDocxText(result.bytes)).text).toBe("ABCEnd\n");
  },
);

it("lets numId zero override list styles", async () => {
  const xml = word(
    '<w:p><w:pPr><w:pStyle w:val="ListBullet"/><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr><w:r><w:t>A</w:t></w:r></w:p>',
  );
  expect(await docxPreview(new JSZip(), xml, "A\n")).toEqual([
    { tag: "p", children: [{ start: 0, end: 1 }] },
  ]);
});
