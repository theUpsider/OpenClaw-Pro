import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterAll, expect, it } from "vitest";

// pdf.js loads its parser from a file next to its own module. In the bundled plugin that
// file was missing, so every PDF page came back without a text layer (spans = []) and
// marking text on PDF pages silently stopped working. Source runs never saw it, so this
// test loads the built plugin itself.
const ENTRY = path.resolve("dist/extensions/docreview/index.js");
const built = fs.existsSync(ENTRY);
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(!built)("the built OpenReview plugin returns a text layer for a text PDF", async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "docreview-dist-"));
  dirs.push(state);
  const files = path.join(state, "files");
  fs.mkdirSync(files);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([600, 800]).drawText("The term ends in May and renews yearly.", {
    x: 60,
    y: 700,
    size: 16,
    font,
  });
  const file = path.join(files, "contract.pdf");
  fs.writeFileSync(file, await pdf.save());

  const plugin = (await import(pathToFileURL(ENTRY).href)).default as {
    register: (api: Record<string, unknown>) => void;
  };
  const methods = new Map<string, (input: unknown) => Promise<void>>();
  const warnings: string[] = [];
  let service: { start: (ctx: unknown) => Promise<void>; stop?: () => Promise<void> } | undefined;
  plugin.register({
    rootDir: path.dirname(ENTRY),
    logger: { warn: (message: string) => warnings.push(message), info: () => {} },
    pluginConfig: { fileRoots: [files], preAnnotation: { enabled: false } },
    registerService: (next: typeof service) => (service = next),
    registerHttpRoute: () => {},
    registerGatewayMethod: (name: string, run: (input: unknown) => Promise<void>) =>
      methods.set(name, run),
    registerTool: () => {},
    session: { controls: { registerControlUiDescriptor: () => {} } },
    runtime: { llm: { complete: async () => ({ text: "" }) } },
  });
  await service!.start({ stateDir: state, config: {} });
  const call = async (method: string, params: Record<string, unknown>) => {
    let out: { ok: boolean; result: unknown; error: unknown } | undefined;
    await methods.get(method)!({
      params,
      client: undefined,
      respond: (ok: boolean, result: unknown, error: unknown) => (out = { ok, result, error }),
    });
    expect(out?.ok, JSON.stringify(out?.error)).toBe(true);
    return out!.result as Record<string, unknown>;
  };
  const ingested = await call("docreview.document.ingest", { path: file });
  const documentId = (ingested.document as { id: string }).id;
  const page = await call("docreview.document.page", { documentId, page: 1, width: 600 });
  expect(warnings.filter((message) => message.includes("PDF text layer"))).toEqual([]);
  expect((page.spans as unknown[]).length).toBeGreaterThan(0);
  await service!.stop?.();
});
