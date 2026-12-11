import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocReviewError } from "./errors.js";
import {
  decodeText,
  hasDocxParts,
  hasPdfSignature,
  resolveWithinRoots,
  sniffFormat,
} from "./ingress.js";

const text = (value: string) => new TextEncoder().encode(value);

async function zipBytes(entries: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(entries)) {
    zip.file(name, content);
  }
  return zip.generateAsync({ type: "uint8array" });
}

describe("format sniffing", () => {
  it("decides by bytes, not by the declared name", async () => {
    expect(sniffFormat({ name: "notes.txt", bytes: text("hallo\n") })).toBe("text");
    expect(sniffFormat({ name: "paper.md", bytes: text("# Titel\n") })).toBe("markdown");
    expect(sniffFormat({ name: "paper.tex", bytes: text("\\section{Titel}\n") })).toBe("latex");
    expect(sniffFormat({ name: "doc.pdf", bytes: text("%PDF-1.7\n%%EOF\n") })).toBe("pdf");
    const docx = await zipBytes({
      "[Content_Types].xml": "<Types/>",
      "word/document.xml": "<w:document/>",
    });
    expect(sniffFormat({ name: "brief.docx", bytes: docx })).toBe("docx");
  });

  it("refuses a declared PDF without a signature", () => {
    expect(() => sniffFormat({ name: "doc.pdf", bytes: text("das ist kein PDF") })).toThrow(
      /PDF signature/,
    );
    expect(() =>
      sniffFormat({ name: "doc.bin", declaredMime: "application/pdf", bytes: text("nope") }),
    ).toThrow(/PDF signature/);
  });

  it("refuses archives that are not Word documents and binaries without a reader", () => {
    expect(() =>
      sniffFormat({
        name: "mappe.odt",
        bytes: new Uint8Array([...text("PK\u0003\u0004"), ...text("mimetypeapplication")]),
      }),
    ).toThrow(/not a Word document/);
    expect(() =>
      sniffFormat({ name: "photo.jpg", bytes: new Uint8Array([0xff, 0xd8, 0x00, 0xff]) }),
    ).toThrow(DocReviewError);
    expect(() => sniffFormat({ name: "alt.doc", bytes: text("legacy") })).toThrow(
      /no reader for .doc/,
    );
  });

  it("decodes UTF-8 text and rejects broken encoding", () => {
    expect(decodeText(text("Gruesse"))).toBe("Gruesse");
    expect(() => decodeText(new Uint8Array([0xff, 0xfe, 0xfd]))).toThrow(/UTF-8/);
  });

  it("recognises the signatures it documents", async () => {
    expect(hasPdfSignature(text("%PDF-"))).toBe(true);
    expect(hasPdfSignature(text("PDF-"))).toBe(false);
    const docx = await zipBytes({
      "[Content_Types].xml": "<Types/>",
      "word/document.xml": "<w:document/>",
    });
    expect(hasDocxParts(docx)).toBe(true);
    // A byte run that merely spells the part name is not a Word document.
    expect(
      hasDocxParts(new Uint8Array([...text("PK\u0003\u0004"), ...text("word/document.xml")])),
    ).toBe(false);
    expect(hasDocxParts(text("PK\u0003\u0004nur xml"))).toBe(false);
  });
});

describe("ingestion roots", () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-roots-"));
    root = path.join(base, "root");
    outside = path.join(base, "outside");
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  it("accepts a file inside a root and refuses everything else", async () => {
    const inside = path.join(root, "paper.md");
    const hidden = path.join(outside, "secret.md");
    const samePrefix = `${root}-andere`;
    await fs.writeFile(inside, "# Titel\n");
    await fs.writeFile(hidden, "# Geheim\n");
    await fs.mkdir(samePrefix, { recursive: true });
    await fs.writeFile(path.join(samePrefix, "paper.md"), "# Titel\n");

    await expect(resolveWithinRoots([root], inside)).resolves.toBe(inside);
    await expect(resolveWithinRoots([root], hidden)).rejects.toThrow(
      /outside the configured ingestion roots/,
    );
    await expect(resolveWithinRoots([root], path.join(samePrefix, "paper.md"))).rejects.toThrow(
      /outside the configured ingestion roots/,
    );
    await expect(resolveWithinRoots([root], "paper.md")).rejects.toThrow(/absolute path/);
    await expect(resolveWithinRoots([root], path.join(root, "fehlt.md"))).rejects.toThrow(
      /does not exist/,
    );
    await expect(resolveWithinRoots([], inside)).rejects.toThrow(/no ingestion root is configured/);
  });

  it("follows a symlink and still refuses the escape", async () => {
    const link = path.join(root, "link.md");
    await fs.writeFile(path.join(outside, "secret.md"), "geheim");
    await fs.symlink(path.join(outside, "secret.md"), link);
    await expect(resolveWithinRoots([root], link)).rejects.toThrow(
      /outside the configured ingestion roots/,
    );
  });
});
