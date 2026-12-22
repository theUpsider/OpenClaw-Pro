import JSZip from "jszip";
import { SaxesParser } from "saxes";
import type { Annotation, AnnotationTool } from "../domain/model.js";
import { DocReviewError } from "../errors.js";

/**
 * Word write-back through OOXML itself. Tracked changes ("w:ins"/"w:del") and Word
 * comments ("w:comment"); the run-level formatting wave (highlight/underline/strike)
 * lands as run formatting. An accepted remark never overwrites a run silently - every
 * edit either lands as a revision mark or is reported as skipped with a reason.
 */
export const DOCX_DOCUMENT_PART = "word/document.xml";
export const DOCX_COMMENTS_PART = "word/comments.xml";

const COMMENTS_REL_TYPE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";
const COMMENTS_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml";
const CONTENT_TYPES_PART = "[Content_Types].xml";
const DOCUMENT_RELS_PART = "word/_rels/document.xml.rels";
const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';

/** Tools whose accepted remark is a Word comment rather than a text change. */
const COMMENT_TOOLS = new Set<AnnotationTool>(["note", "comment", "text-box", "stamp"]);
const FORMAT_TOOLS = new Map<AnnotationTool, { name: string; value: string }>([
  ["highlight", { name: "w:highlight", value: "yellow" }],
  ["underline", { name: "w:u", value: "single" }],
  ["strikethrough", { name: "w:strike", value: "true" }],
]);

export type DocxTextSegment = { start: number; end: number; text: string };
export type DocxTextRun = { simple: boolean; segments: DocxTextSegment[] };
export type DocxParagraph = { index: number; start: number; end: number };

export type DocxText = {
  part: string;
  /** Paragraph text joined with "\n"; a trailing "\n" closes the last paragraph. */
  text: string;
  paragraphs: DocxParagraph[];
  runs: DocxTextRun[];
};

export type DocxApplyResult = {
  bytes: Uint8Array;
  applied: string[];
  skipped: { annotationId: string; reason: string }[];
  changedParts: string[];
  comments: number;
};

type Block = { start: number; openEnd: number; end: number };
type Piece = {
  from: number;
  to: number;
  kind: "delete" | "format" | "comment";
  tool: AnnotationTool;
  replacement?: string;
  first: boolean;
  last: boolean;
  commentId?: number;
};

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_all, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/gu, (_all, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&amp;/gu, "&");
}

function encodeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function findBlocks(xml: string, tag: string, from = 0, to = xml.length): Block[] {
  const pattern = new RegExp(`<(/?)${tag}(?=[\\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>`, "gu");
  const blocks: Block[] = [];
  let depth = 0;
  let start = 0;
  let openEnd = 0;
  for (const match of xml.slice(from, to).matchAll(pattern)) {
    const at = from + match.index;
    const end = at + match[0].length;
    if (match[1]) {
      if (depth > 0 && --depth === 0) {
        blocks.push({ start, openEnd, end });
      }
    } else if (match[0].endsWith("/>")) {
      if (depth === 0) {
        blocks.push({ start: at, openEnd: end, end });
      }
    } else {
      if (depth === 0) {
        start = at;
        openEnd = end;
      }
      depth++;
    }
  }
  return blocks;
}

export function visibleDocxXml(xml: string): string {
  const hidden = findBlocks(xml, "(?:w:del|w:moveFrom)");
  if (!hidden.length) {
    return xml;
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end } of hidden) {
    parts.push(xml.slice(cursor, start), " ".repeat(end - start));
    cursor = end;
  }
  parts.push(xml.slice(cursor));
  return parts.join("");
}

type ParsedRun = {
  xmlStart: number;
  xmlEnd: number;
  simple: boolean;
  rPr: string | null;
  segments: { text: string }[];
  textStart: number;
  textEnd: number;
};

function parseRun(xml: string, block: Block, textStart: number): ParsedRun {
  const { openEnd } = block;
  const innerEnd = Math.max(openEnd, block.end - "</w:r>".length);
  const inner = xml.slice(openEnd, innerEnd);
  const properties = findBlocks(inner, "w:rPr");
  const textBlocks = findBlocks(inner, "w:t");
  const rPrBlock = properties[0];
  const rPr = rPrBlock ? inner.slice(rPrBlock.start, rPrBlock.end) : null;
  const segments: ParsedRun["segments"] = [];
  for (const tBlock of textBlocks) {
    const textEnd = Math.max(tBlock.openEnd, tBlock.end - "</w:t>".length);
    segments.push({ text: decodeXml(inner.slice(tBlock.openEnd, textEnd)) });
  }
  const selfClosing = openEnd === block.end;
  // Remove every child in one descending pass: slicing from the end keeps the offsets valid.
  let rest = inner;
  for (const child of [...properties, ...textBlocks].toSorted((a, b) => b.start - a.start)) {
    rest = rest.slice(0, child.start) + rest.slice(child.end);
  }
  const textLength = segments.reduce((total, segment) => total + segment.text.length, 0);
  return {
    xmlStart: block.start,
    xmlEnd: block.end,
    simple: !selfClosing && rest.trim().length === 0 && segments.length <= 1,
    rPr,
    segments,
    textStart,
    textEnd: textStart + textLength,
  };
}

type ParsedDocument = { xml: string; text: string; paragraphs: DocxParagraph[]; runs: ParsedRun[] };

function parseDocument(xml: string): ParsedDocument {
  const paragraphs: DocxParagraph[] = [];
  const runs: ParsedRun[] = [];
  let text = "";
  let paragraphIndex = 0;
  const visible = visibleDocxXml(xml);
  for (const pBlock of findBlocks(visible, "w:p")) {
    const paragraphStart = text.length;
    const { openEnd } = pBlock;
    const innerEnd = Math.max(openEnd, pBlock.end - "</w:p>".length);
    for (const rBlock of findBlocks(visible, "w:r", openEnd, innerEnd)) {
      const run = parseRun(visible, rBlock, text.length);
      if (xml.slice(rBlock.start, rBlock.end) !== visible.slice(rBlock.start, rBlock.end)) {
        run.simple = false;
      }
      text += run.segments.map((segment) => segment.text).join("");
      if (run.segments.length > 0) {
        runs.push(run);
      }
    }
    paragraphs.push({ index: paragraphIndex, start: paragraphStart, end: text.length });
    paragraphIndex += 1;
    text += "\n";
  }
  return { xml, text, paragraphs, runs };
}

export async function loadZip(bytes: Uint8Array): Promise<JSZip> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new DocReviewError("unsupported-format", "the Word document could not be unpacked");
  }
  if (!zip.file(DOCX_DOCUMENT_PART)) {
    throw new DocReviewError("unsupported-format", "this archive has no word/document.xml");
  }
  return zip;
}

export async function readDocxPart(bytes: Uint8Array, part: string): Promise<string> {
  const zip = await loadZip(bytes);
  const file = zip.file(part);
  if (!file) {
    throw new DocReviewError("unsupported-format", `the Word document has no ${part}`);
  }
  return file.async("string");
}

/** Extracts the visible text of a .docx with paragraph and run offsets. */
export async function extractDocxText(bytes: Uint8Array): Promise<DocxText> {
  const xml = await readDocxPart(bytes, DOCX_DOCUMENT_PART);
  return extractFromXml(xml);
}

export function extractFromXml(xml: string): DocxText {
  const parsed = parseDocument(xml);
  return {
    part: DOCX_DOCUMENT_PART,
    text: parsed.text,
    paragraphs: parsed.paragraphs,
    runs: parsed.runs.map((run) => ({
      simple: run.simple,
      segments: run.segments.map((segment) => ({
        start:
          run.textStart +
          run.segments
            .slice(0, run.segments.indexOf(segment))
            .reduce((total, prior) => total + prior.text.length, 0),
        end:
          run.textStart +
          run.segments
            .slice(0, run.segments.indexOf(segment))
            .reduce((total, prior) => total + prior.text.length, 0) +
          segment.text.length,
        text: segment.text,
      })),
    })),
  };
}

export type DocxApplyOptions = { author: string; date: string };

function xmlRoot(xml: string, expected: string) {
  const parser = new SaxesParser();
  type Range = { start: number; end: number };
  const children: (Range & {
    name: string;
    attributes: Record<string, string>;
    idRange?: Range;
  })[] = [];
  let idRange: Range | undefined;
  let depth = 0;
  let end = 0;
  let empty = false;
  const invalid = () => {
    throw new DocReviewError(
      "unsupported-format",
      `invalid Word XML: expected a single ${expected} root`,
    );
  };
  parser.on("error", invalid);
  parser.on("doctype", invalid);
  parser.on("attribute", ({ name }) => {
    if (depth === 1 && name === "w:id") {
      const quoteAt = parser.position - 1;
      const start = xml.lastIndexOf(xml.charAt(quoteAt), quoteAt - 1) + 1;
      idRange = { start, end: quoteAt };
    }
  });
  parser.on("opentag", ({ name, attributes }) => {
    if (depth === 0 && name !== expected) {
      invalid();
    }
    if (depth === 1) {
      const start = xml.lastIndexOf("<", parser.position - 1);
      children.push({ name, attributes, start, end: parser.position, idRange });
      idRange = undefined;
    }
    depth++;
  });
  parser.on("closetag", (tag) => {
    depth--;
    if (depth === 1) {
      children.at(-1)!.end = parser.position;
    }
    if (depth === 0) {
      end = parser.position;
      empty = tag.isSelfClosing;
    }
  });
  parser.write(xml).close();
  return {
    children,
    insert(element: string, before?: string) {
      if (empty) {
        return `${xml.slice(0, end - 2)}>${element}</${expected}>${xml.slice(end)}`;
      }
      const at =
        children.find((child) => child.name === before)?.start ?? xml.lastIndexOf("<", end - 1);
      return xml.slice(0, at) + element + xml.slice(at);
    },
  };
}

function runProperties(rPr: string | null, allocateId: () => number) {
  const change = rPr?.includes("<w:rPrChange")
    ? xmlRoot(rPr, "w:rPr").children.find((child) => child.name === "w:rPrChange")
    : undefined;
  if (!rPr || !change) {
    return { original: () => rPr, inserted: rPr };
  }
  const { start, end, idRange } = change;
  return {
    original(offset: number) {
      if (offset === 0) {
        return rPr;
      }
      if (!idRange) {
        throw new DocReviewError("unsupported-format", "the Word formatting change has no w:id");
      }
      return rPr.slice(0, idRange.start) + allocateId() + rPr.slice(idRange.end);
    },
    inserted: rPr.slice(0, start) + rPr.slice(end),
  };
}

function formatRPr(rPr: string | null, tool: AnnotationTool): string {
  const { name, value } = FORMAT_TOOLS.get(tool)!;
  const element = `<${name} w:val="${value}"/>`;
  if (!rPr) {
    return `<w:rPr>${element}</w:rPr>`;
  }
  const root = xmlRoot(rPr, "w:rPr");
  return root.children.some((child) => child.name === name)
    ? rPr
    : root.insert(element, "w:rPrChange");
}

function plainRun(rPr: string | null, text: string): string {
  return `<w:r>${rPr ?? ""}<w:t xml:space="preserve">${encodeXml(text)}</w:t></w:r>`;
}

function deletedRun(
  rPr: string | null,
  text: string,
  changeId: number,
  opts: DocxApplyOptions,
): string {
  return `<w:del w:id="${changeId}" w:author="${encodeXml(opts.author)}" w:date="${opts.date}"><w:r>${rPr ?? ""}<w:delText xml:space="preserve">${encodeXml(text)}</w:delText></w:r></w:del>`;
}

function insertedRun(
  rPr: string | null,
  text: string,
  changeId: number,
  opts: DocxApplyOptions,
): string {
  return `<w:ins w:id="${changeId}" w:author="${encodeXml(opts.author)}" w:date="${opts.date}"><w:r>${rPr ?? ""}<w:t xml:space="preserve">${encodeXml(text)}</w:t></w:r></w:ins>`;
}

function commentReferenceRun(commentId: number): string {
  return `<w:commentRangeEnd w:id="${commentId}"/><w:r><w:commentReference w:id="${commentId}"/></w:r>`;
}

/**
 * Applies accepted annotations to `word/document.xml`. Anchors address the extracted
 * text of the part (`office-range`); a remark the writer cannot place safely is
 * reported as skipped instead of being dropped or applied in the wrong spot.
 */
export async function applyDocxAnnotations(
  bytes: Uint8Array,
  annotations: readonly Annotation[],
  opts: DocxApplyOptions,
): Promise<DocxApplyResult> {
  const zip = await loadZip(bytes);
  const xml = await readDocxPart(bytes, DOCX_DOCUMENT_PART);
  const parsed = parseDocument(xml);
  const applied: string[] = [];
  const skipped: { annotationId: string; reason: string }[] = [];
  const planned = new Map<number, Piece[]>();
  const comments: string[] = [];
  const existing = await zip.file(DOCX_COMMENTS_PART)?.async("string");
  const allocateId = markupIdAllocator(xml, existing ?? "");

  for (const annotation of annotations) {
    const anchor = annotation.anchor;
    if (anchor.kind !== "office-range") {
      skipped.push({
        annotationId: annotation.id,
        reason: `a ${anchor.kind} anchor does not address Word text`,
      });
      continue;
    }
    if (anchor.part !== DOCX_DOCUMENT_PART) {
      skipped.push({
        annotationId: annotation.id,
        reason: `write-back for the part ${anchor.part} is not in this change yet`,
      });
      continue;
    }
    if (anchor.end > parsed.text.length || anchor.start < 0 || anchor.end <= anchor.start) {
      skipped.push({
        annotationId: annotation.id,
        reason: "the recorded range is outside the document text",
      });
      continue;
    }
    const replacement = annotation.proposal?.replacement;
    const kind: Piece["kind"] | undefined =
      replacement !== undefined
        ? "delete"
        : COMMENT_TOOLS.has(annotation.tool)
          ? "comment"
          : FORMAT_TOOLS.has(annotation.tool)
            ? "format"
            : undefined;
    if (!kind) {
      skipped.push({
        annotationId: annotation.id,
        reason: `the tool ${annotation.tool} has no Word representation here`,
      });
      continue;
    }
    if (kind === "comment" && annotation.body.trim().length === 0) {
      skipped.push({ annotationId: annotation.id, reason: "a Word comment needs its remark text" });
      continue;
    }
    const covered = parsed.runs
      .map((run, index) => ({ run, index }))
      .filter(
        ({ run }) =>
          run.textEnd > run.textStart && run.textEnd > anchor.start && run.textStart < anchor.end,
      );
    if (covered.length === 0) {
      skipped.push({
        annotationId: annotation.id,
        reason: "the range does not cover any run text",
      });
      continue;
    }
    if (covered.some(({ run }) => !run.simple)) {
      skipped.push({
        annotationId: annotation.id,
        reason: "a covered run carries content this change cannot split safely",
      });
      continue;
    }
    if (
      kind === "delete" &&
      covered.some(({ run, index }) =>
        planned
          .get(index)
          ?.some(
            (piece) =>
              piece.kind === "delete" &&
              run.textStart + piece.from < anchor.end &&
              run.textStart + piece.to > anchor.start,
          ),
      )
    ) {
      skipped.push({
        annotationId: annotation.id,
        reason: "the replacement overlaps an earlier replacement",
      });
      continue;
    }
    const comment = kind === "comment" ? allocateId() : undefined;
    if (comment !== undefined) {
      comments.push(commentEntry(comment, annotation.body, annotation.author, opts.date));
    }
    for (const [order, { run, index }] of covered.entries()) {
      const from = Math.max(0, anchor.start - run.textStart);
      const to = Math.min(run.textEnd - run.textStart, anchor.end - run.textStart);
      const piece: Piece = {
        from,
        to,
        kind,
        tool: annotation.tool,
        first: order === 0,
        last: order === covered.length - 1,
      };
      if (replacement !== undefined) {
        piece.replacement = replacement;
      }
      if (comment !== undefined) {
        piece.commentId = comment;
      }
      const list = planned.get(index) ?? [];
      list.push(piece);
      planned.set(index, list);
    }
    applied.push(annotation.id);
  }

  if (applied.length === 0) {
    return { bytes, applied, skipped, changedParts: [], comments: 0 };
  }

  const rebuilt = rebuildDocumentXml(parsed, planned, opts, allocateId);
  zip.file(DOCX_DOCUMENT_PART, rebuilt);
  const changedParts = [DOCX_DOCUMENT_PART];
  if (comments.length > 0) {
    await writeComments(zip, existing, comments);
    changedParts.push(DOCX_COMMENTS_PART, CONTENT_TYPES_PART, DOCUMENT_RELS_PART);
  }
  const out = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  return { bytes: out, applied, skipped, changedParts, comments: comments.length };
}

function rebuildDocumentXml(
  parsed: ParsedDocument,
  planned: Map<number, Piece[]>,
  opts: DocxApplyOptions,
  allocateId: () => number,
): string {
  const edits: { start: number; end: number; text: string }[] = [];
  for (const [index, pieces] of planned) {
    const run = parsed.runs[index];
    if (!run) {
      continue;
    }
    const segmentText = run.segments[0]?.text ?? "";
    const edges = pieces
      .flatMap((piece) => [
        { at: piece.from, opening: true, piece },
        { at: piece.to, opening: false, piece },
      ])
      .toSorted((a, b) => a.at - b.at || Number(a.opening) - Number(b.opening));
    const properties = runProperties(run.rPr, allocateId);
    const formats = new Set<Piece>();
    function formatted(base: string | null) {
      let props = base;
      for (const format of formats) {
        props = formatRPr(props, format.tool);
      }
      return props;
    }
    let deletion: Piece | undefined;
    let cursor = 0;
    const parts: string[] = [];
    for (const { at, opening, piece } of edges) {
      if (at > cursor) {
        const text = segmentText.slice(cursor, at);
        const props = formatted(properties.original(cursor));
        if (deletion) {
          parts.push(deletedRun(props, text, allocateId(), opts));
          if (at === deletion.to && deletion.last && deletion.replacement !== undefined) {
            parts.push(
              insertedRun(formatted(properties.inserted), deletion.replacement, allocateId(), opts),
            );
          }
        } else {
          parts.push(plainRun(props, text));
        }
        cursor = at;
      }
      if (piece.kind === "delete") {
        deletion = opening ? piece : undefined;
      } else if (piece.kind === "format") {
        if (opening) {
          formats.add(piece);
        } else {
          formats.delete(piece);
        }
      } else if (piece.commentId !== undefined) {
        if (opening && piece.first) {
          parts.push(`<w:commentRangeStart w:id="${piece.commentId}"/>`);
        } else if (!opening && piece.last) {
          parts.push(commentReferenceRun(piece.commentId));
        }
      }
    }
    const tail = segmentText.slice(cursor);
    if (tail.length > 0) {
      parts.push(plainRun(properties.original(cursor), tail));
    }
    edits.push({ start: run.xmlStart, end: run.xmlEnd, text: parts.join("") });
  }
  const orderedEdits = edits.toSorted((a, b) => a.start - b.start);
  let out = parsed.xml;
  for (const edit of orderedEdits.toReversed()) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

function markupIdAllocator(...parts: string[]) {
  const used = new Set<number>();
  for (const xml of parts) {
    for (const match of xml.matchAll(/\sw:id\s*=\s*["']\s*\+?(\d+)\s*["']/gu)) {
      used.add(Number(match[1]));
    }
  }
  let next = 1;
  return () => {
    while (used.has(next)) {
      next++;
    }
    return next++;
  };
}

function commentEntry(id: number, body: string, author: string, date: string): string {
  return `<w:comment w:id="${id}" w:author="${encodeXml(author)}" w:date="${date}"><w:p><w:r><w:t xml:space="preserve">${encodeXml(body)}</w:t></w:r></w:p></w:comment>`;
}

async function writeComments(
  zip: JSZip,
  existing: string | undefined,
  entries: string[],
): Promise<void> {
  const xml =
    existing ??
    `${XML_DECLARATION}<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>`;
  zip.file(DOCX_COMMENTS_PART, xmlRoot(xml, "w:comments").insert(entries.join("")));
  await ensureContentType(zip);
  await ensureCommentsRelationship(zip);
}

async function ensureContentType(zip: JSZip): Promise<void> {
  const file = zip.file(CONTENT_TYPES_PART);
  const xml = file
    ? await file.async("string")
    : `${XML_DECLARATION}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`;
  const root = xmlRoot(xml, "Types");
  if (
    root.children.some(
      ({ name, attributes }) => name === "Override" && attributes.PartName === "/word/comments.xml",
    )
  ) {
    return;
  }
  const override = `<Override PartName="/word/comments.xml" ContentType="${COMMENTS_CONTENT_TYPE}"/>`;
  zip.file(CONTENT_TYPES_PART, root.insert(override));
}

async function ensureCommentsRelationship(zip: JSZip): Promise<void> {
  const file = zip.file(DOCUMENT_RELS_PART);
  if (!file) {
    throw new DocReviewError(
      "unsupported-format",
      "the Word document has no word/_rels/document.xml.rels; comments cannot be attached",
    );
  }
  const xml = await file.async("string");
  const root = xmlRoot(xml, "Relationships");
  let maxId = 0;
  for (const { name, attributes } of root.children) {
    if (name !== "Relationship") {
      continue;
    }
    if (attributes.Type === COMMENTS_REL_TYPE) {
      return;
    }
    const match = attributes.Id?.match(/^rId(\d+)$/u);
    if (match) {
      const value = Number(match[1]);
      if (Number.isSafeInteger(value) && value > maxId) {
        maxId = value;
      }
    }
  }
  const rel = `<Relationship Id="rId${maxId + 1}" Type="${COMMENTS_REL_TYPE}" Target="comments.xml"/>`;
  zip.file(DOCUMENT_RELS_PART, root.insert(rel));
}
