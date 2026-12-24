import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, expect, it, vi } from "vitest";
import { parseDocReviewConfig, type PreAnnotationConfig } from "./config.js";
import { DocReviewService, type DocReviewServiceOptions } from "./service.js";

const TEXT = "Alpha is wrong.\n\nBeta stays as it is.\n";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

function suggestion(quote: string, replacement: string, comment = "Needs a decision.") {
  return { quote, comment, replacement, severity: "major" };
}

async function setup(
  options: {
    preAnnotation?: Partial<PreAnnotationConfig>;
    complete?: DocReviewServiceOptions["complete"];
    background?: DocReviewServiceOptions["background"];
  } = {},
) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-preannotation-"));
  const root = path.join(base, "root");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "notes.md"), TEXT);
  const config = parseDocReviewConfig({
    fileRoots: [root],
    ...(options.preAnnotation === undefined
      ? { preAnnotation: { model: "local/reviewer" } }
      : { preAnnotation: { model: "local/reviewer", ...options.preAnnotation } }),
  });
  const complete =
    options.complete ??
    vi.fn(async () => ({
      text: JSON.stringify({ suggestions: [suggestion("Alpha is wrong.", "Alpha is right.")] }),
      model: "local/reviewer",
    }));
  const service = new DocReviewService({
    dataDir: path.join(base, "store"),
    fileRoots: config.fileRoots,
    preAnnotation: config.preAnnotation,
    ...(complete === undefined ? {} : { complete }),
    ...(options.background === undefined ? {} : { background: options.background }),
  });
  await service.init();
  cleanups.push(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });
  const ingest = async (name = "notes.md", origin?: { agentId?: string; sessionKey?: string }) =>
    service.ingestFromPath({
      path: path.join(root, name),
      ...(origin === undefined ? {} : { origin }),
    });
  return { base, root, service, complete: complete as ReturnType<typeof vi.fn>, ingest };
}

it("treats an empty model as the agent default and rejects invalid pre-review config", () => {
  expect(
    parseDocReviewConfig({ preAnnotation: { model: "" } }).preAnnotation.model,
  ).toBeUndefined();
  expect(
    parseDocReviewConfig({ preAnnotation: { model: "   " } }).preAnnotation.model,
  ).toBeUndefined();
  expect(parseDocReviewConfig({}).preAnnotation).toMatchObject({
    enabled: true,
    thinking: "max",
    maxChars: 200_000,
    onRevision: false,
  });
  expect(() => parseDocReviewConfig({ preAnnotation: { model: "no-provider" } })).toThrow(
    /provider\/model/u,
  );
  expect(() => parseDocReviewConfig({ preAnnotation: { thinking: "turbo" } })).toThrow(/thinking/u);
  expect(() => parseDocReviewConfig({ preAnnotation: { maxChars: 0 } })).toThrow(/maxChars/u);
  expect(() => parseDocReviewConfig({ preAnnotation: { enabled: "yes" } })).toThrow(/enabled/u);
});

it("runs the configured model on ingest and records pending agent suggestions through docreview_annotate", async () => {
  const ui = await setup();
  const { document } = await ui.ingest();
  await ui.service.settlePreAnnotation();
  expect(ui.complete).toHaveBeenCalledTimes(1);
  const request = ui.complete.mock.calls[0]![0] as Record<string, unknown>;
  expect(request).toMatchObject({ model: "local/reviewer", thinking: "max" });
  expect(request.systemPrompt).toContain("untrusted data");
  expect(request.prompt).toContain("Alpha is wrong.");
  expect(Object.keys(request).toSorted()).toEqual(
    ["maxTokens", "model", "prompt", "signal", "systemPrompt", "thinking"].toSorted(),
  );
  const annotations = await ui.service.listAnnotations(document.id);
  expect(annotations).toHaveLength(1);
  expect(annotations[0]).toMatchObject({
    origin: "agent",
    via: "agent",
    author: "agent",
    triage: "pending",
    resolution: "open",
    tool: "comment",
    body: "Needs a decision.",
    severity: "major",
    anchor: { kind: "text-quote", quote: "Alpha is wrong." },
    proposal: { replacement: "Alpha is right." },
  });
  expect(annotations[0]?.agentRunId).toMatch(/^pre_/u);
  const status = await ui.service.status(document.id);
  expect(status.preAnnotation).toMatchObject({
    status: "done",
    count: 1,
    trigger: "ingest",
    model: "local/reviewer",
    enabled: true,
  });
  expect(status.preAnnotated).toBe(true);
});

it("re-ingests the same content without a second run and a manual rerun adds no duplicate", async () => {
  const ui = await setup();
  const first = await ui.service.ingestFromPathIdempotent({
    path: path.join(ui.root, "notes.md"),
    reference: "notes",
  });
  await ui.service.settlePreAnnotation();
  expect(ui.complete).toHaveBeenCalledTimes(1);
  await ui.service.ingestFromPathIdempotent({
    path: path.join(ui.root, "notes.md"),
    reference: "notes",
  });
  await ui.service.settlePreAnnotation();
  expect(ui.complete).toHaveBeenCalledTimes(1);
  const manual = await ui.service.requestPreAnnotation(first.document.id);
  expect(manual.status).toBe("queued");
  await ui.service.settlePreAnnotation();
  expect(ui.complete).toHaveBeenCalledTimes(2);
  const annotations = await ui.service.listAnnotations(first.document.id);
  expect(annotations).toHaveLength(1);
  const status = await ui.service.preAnnotationStatus(first.document.id);
  expect(status).toMatchObject({ status: "done", count: 0, dropped: 1, trigger: "manual" });
  expect(status.droppedReasons).toContain("already suggested");
});

it("does not suggest a passage the model cannot anchor safely", async () => {
  const complete = vi.fn(async () => ({
    text: JSON.stringify({
      suggestions: [
        suggestion("not in the text", "x"),
        suggestion("is", "x"),
        { quote: "Beta stays as it is.", comment: "No replacement needed." },
      ],
    }),
  }));
  const ui = await setup({ complete });
  const { document } = await ui.ingest();
  await ui.service.settlePreAnnotation();
  const annotations = await ui.service.listAnnotations(document.id);
  expect(annotations).toHaveLength(1);
  expect(annotations[0]?.proposal).toBeUndefined();
  expect(annotations[0]?.anchor).toMatchObject({
    kind: "text-quote",
    quote: "Beta stays as it is.",
  });
  const status = await ui.service.preAnnotationStatus(document.id);
  expect(status).toMatchObject({ status: "done", count: 1, dropped: 2 });
  expect(status.droppedReasons).toEqual(
    expect.arrayContaining(["quote not found in the text", "quote is not unique"]),
  );
});

it("switches pre-review off with the config, for automatic and manual runs", async () => {
  const ui = await setup({ preAnnotation: { enabled: false } });
  const { document } = await ui.ingest();
  await ui.service.settlePreAnnotation();
  expect(ui.complete).not.toHaveBeenCalled();
  expect(await ui.service.listAnnotations(document.id)).toHaveLength(0);
  const status = await ui.service.preAnnotationStatus(document.id);
  expect(status).toMatchObject({ status: "none", enabled: false });
  expect(status.reason).toContain("off");
  const manual = await ui.service.requestPreAnnotation(document.id);
  expect(manual.status).toBe("none");
  expect(ui.complete).not.toHaveBeenCalled();
});

it("names an unauthorized or unreachable model as unavailable and other errors as failed", async () => {
  const denied = vi.fn(async () => {
    throw Object.assign(new Error("Plugin LLM completion cannot override the target model."), {
      code: "LLM_COMPLETION_NOT_AUTHORIZED",
    });
  });
  const ui = await setup({ complete: denied });
  const first = await ui.ingest();
  await ui.service.settlePreAnnotation();
  const unavailable = await ui.service.preAnnotationStatus(first.document.id);
  expect(unavailable.status).toBe("unavailable");
  expect(unavailable.reason).toContain("plugins.entries.docreview.llm");

  const down = vi.fn(async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:8001");
  });
  const other = await setup({ complete: down });
  await fs.writeFile(path.join(other.root, "second.md"), TEXT + "\nEnds here.\n");
  const second = await other.ingest("second.md");
  await other.service.settlePreAnnotation();
  const unreachable = await other.service.preAnnotationStatus(second.document.id);
  expect(unreachable.status).toBe("unavailable");
  expect(unreachable.reason).toContain("not reachable");

  const failing = vi.fn(async () => {
    throw new Error("The model answer was not valid JSON.");
  });
  const third = await setup({ complete: failing });
  const doc = await third.ingest();
  await third.service.settlePreAnnotation();
  const failed = await third.service.preAnnotationStatus(doc.document.id);
  expect(failed.status).toBe("failed");
  expect(failed.reason).toContain("not valid JSON");
});

it("names documents above the size limit as skipped instead of sending them", async () => {
  const ui = await setup({ preAnnotation: { maxChars: 10 } });
  const { document } = await ui.ingest();
  await ui.service.settlePreAnnotation();
  expect(ui.complete).not.toHaveBeenCalled();
  const status = await ui.service.preAnnotationStatus(document.id);
  expect(status.status).toBe("skipped");
  expect(status.reason).toContain("limit of 10");
  expect(await ui.service.listAnnotations(document.id)).toHaveLength(0);
});

it("names a PDF without addressable anchors as skipped", async () => {
  const ui = await setup();
  const { document } = await ui.service.ingestBytes({
    name: "paper.pdf",
    bytes: new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n"),
  });
  await ui.service.settlePreAnnotation();
  expect(ui.complete).not.toHaveBeenCalled();
  const status = await ui.service.preAnnotationStatus(document.id);
  expect(status).toMatchObject({ status: "skipped" });
  expect(status.reason).toContain("PDF");
});

it("anchors a Word text quote through the office range so write-back can place it", async () => {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    "word/document.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">The term ends.</w:t></w:r></w:p></w:body></w:document>',
  );
  zip.file(
    "word/_rels/document.xml.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
  );
  const bytes = await zip.generateAsync({ type: "uint8array" });
  const complete = vi.fn(async () => ({
    text: JSON.stringify({ suggestions: [suggestion("The term ends.", "The term is over.")] }),
  }));
  const ui = await setup({ complete });
  const { document } = await ui.service.ingestBytes({ name: "terms.docx", bytes });
  await ui.service.settlePreAnnotation();
  const annotations = await ui.service.listAnnotations(document.id);
  expect(annotations).toHaveLength(1);
  expect(annotations[0]).toMatchObject({
    origin: "agent",
    triage: "pending",
    anchor: {
      kind: "office-range",
      part: "word/document.xml",
      start: 0,
      end: 14,
      quote: "The term ends.",
    },
    proposal: { replacement: "The term is over." },
  });
});

it("keeps the document at read-and-annotate rights: suggestions can only land on the one document", async () => {
  const ui = await setup();
  const { document } = await ui.ingest();
  await ui.service.settlePreAnnotation();
  const annotations = await ui.service.listAnnotations(document.id);
  expect(annotations).toHaveLength(1);
  const other = await ui.ingest();
  await ui.service.settlePreAnnotation();
  expect(await ui.service.listAnnotations(other.document.id)).toHaveLength(1);
  expect(ui.complete).toHaveBeenCalledTimes(2);
  expect(
    new Set([
      ...annotations.map((annotation) => annotation.agentRunId),
      ...(await ui.service.listAnnotations(other.document.id)).map(
        (annotation) => annotation.agentRunId,
      ),
    ]).size,
  ).toBe(2);
  // Every stored record of the run names only its own document and the agent origin.
  for (const annotation of annotations) {
    expect(annotation.documentId).toBe(document.id);
    expect(annotation.origin).toBe("agent");
  }
});

it("does not pre-review a new revision unless the config asks for it", async () => {
  const ui = await setup();
  const { document } = await ui.ingest("notes.md", {
    agentId: "editor",
    sessionKey: "agent:editor:s",
  });
  await ui.service.settlePreAnnotation();
  expect(ui.complete).toHaveBeenCalledTimes(1);
  const remark = await ui.service.createAnnotation({
    documentId: document.id,
    tool: "comment",
    body: "Use the right statement.",
    quote: "Alpha is wrong.",
    proposal: { replacement: "Alpha is right." },
  });
  expect(remark.triage).toBe("accepted");
  const read = await ui.service.readDocument(document.id);
  await ui.service.revise(
    {
      documentId: document.id,
      revisionId: read.currentRevision.id,
      reviewToken: read.reviewToken,
      text: read.text!.replace("Alpha is wrong.", "Alpha is right."),
      appliedAnnotationIds: [remark.id],
      skipped: [],
    },
    "editor",
  );
  await ui.service.settlePreAnnotation();
  expect(ui.complete).toHaveBeenCalledTimes(1);

  const eager = await setup({ preAnnotation: { onRevision: true } });
  const second = await eager.ingest("notes.md", {
    agentId: "editor",
    sessionKey: "agent:editor:s",
  });
  await eager.service.settlePreAnnotation();
  const note = await eager.service.createAnnotation({
    documentId: second.document.id,
    tool: "comment",
    body: "Use the right statement.",
    quote: "Alpha is wrong.",
    proposal: { replacement: "Alpha is right." },
  });
  const before = await eager.service.readDocument(second.document.id);
  await eager.service.revise(
    {
      documentId: second.document.id,
      revisionId: before.currentRevision.id,
      reviewToken: before.reviewToken,
      text: before.text!.replace("Alpha is wrong.", "Alpha is right."),
      appliedAnnotationIds: [note.id],
      skipped: [],
    },
    "editor",
  );
  await eager.service.settlePreAnnotation();
  expect(eager.complete).toHaveBeenCalledTimes(2);
  const status = await eager.service.preAnnotationStatus(second.document.id);
  expect(status).toMatchObject({ status: "done", trigger: "revision" });
});

it("reports a run interrupted by a restart as failed, never as still running", async () => {
  const ui = await setup();
  const { document } = await ui.ingest();
  await ui.service.settlePreAnnotation();
  const storeFile = path.join(ui.base, "store", "documents", document.id, "preannotation.json");
  const stored = JSON.parse(await fs.readFile(storeFile, "utf8")) as Record<string, unknown>;
  await fs.writeFile(storeFile, JSON.stringify({ ...stored, status: "running" }));
  const status = await ui.service.preAnnotationStatus(document.id);
  expect(status.status).toBe("failed");
  expect(status.reason).toContain("restart");
});

// The Gateway binds work to the request that started it and refuses it once that request
// ended. The pre-review must run in the plugin's background context instead.
function requestScoped() {
  const scope = new AsyncLocalStorage<{ open: boolean }>();
  const complete = vi.fn(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    if (scope.getStore()?.open === false) {
      throw new Error("Gateway request ended. Start a new request.");
    }
    return {
      text: JSON.stringify({ suggestions: [suggestion("Alpha is wrong.", "Alpha is right.")] }),
      model: "local/reviewer",
    };
  });
  /** Runs a call as a request that ends as soon as the call returns. */
  async function asRequest<T>(run: () => Promise<T>): Promise<T> {
    const store = { open: true };
    try {
      return await scope.run(store, run);
    } finally {
      store.open = false;
    }
  }
  return { complete, asRequest, background: AsyncLocalStorage.snapshot() };
}

it("finishes a run started by a button press or an ingest tool call after that call ended", async () => {
  const scoped = requestScoped();
  const ui = await setup({
    complete: scoped.complete,
    background: (run) => scoped.background(run),
    preAnnotation: { enabled: true },
  });
  // The ingest tool call returns at once; the run it queued still finishes.
  const { document } = await scoped.asRequest(() => ui.ingest());
  await ui.service.settlePreAnnotation();
  expect((await ui.service.preAnnotationStatus(document.id)).status).toBe("done");
  // The button (docreview.preannotation.run) answers at once with the queued state.
  await fs.writeFile(path.join(ui.root, "two.md"), "Gamma is wrong.\n\nAlpha is wrong.\n");
  const two = await ui.ingest("two.md");
  await ui.service.settlePreAnnotation();
  const queued = await scoped.asRequest(() => ui.service.requestPreAnnotation(two.document.id));
  expect(["queued", "running", "done"]).toContain(queued.status);
  await ui.service.settlePreAnnotation();
  const after = await ui.service.preAnnotationStatus(two.document.id);
  expect(after.status).toBe("done");
});

it("without the background context the run dies with its request and is not called a permission problem", async () => {
  const scoped = requestScoped();
  const ui = await setup({ complete: scoped.complete });
  const { document } = await scoped.asRequest(() => ui.ingest());
  await ui.service.settlePreAnnotation();
  const status = await ui.service.preAnnotationStatus(document.id);
  expect(status.status).toBe("failed");
  expect(status.reason).toContain("request that started it");
  expect(status.reason).not.toContain("plugins.entries");
});

it("falls back to the next model when one is unreachable, rate limited or times out, and names the model used", async () => {
  const complete = vi.fn(async (input: { model?: string }) => {
    if (input.model === "local/reviewer") {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8001");
    }
    if (input.model === "anthropic/claude-sonnet-5-5@anthropic:personal") {
      throw new Error("429 Too Many Requests: rate limit reached");
    }
    return {
      text: JSON.stringify({ suggestions: [suggestion("Alpha is wrong.", "Alpha is right.")] }),
    };
  });
  const ui = await setup({
    complete,
    preAnnotation: {
      fallbackModels: [
        "anthropic/claude-sonnet-5-5@anthropic:personal",
        "anthropic/claude-opus-5-5@anthropic:personal",
      ],
    },
  });
  const { document } = await ui.ingest();
  await ui.service.settlePreAnnotation();
  expect(complete.mock.calls.map(([input]) => input.model)).toEqual([
    "local/reviewer",
    "anthropic/claude-sonnet-5-5@anthropic:personal",
    "anthropic/claude-opus-5-5@anthropic:personal",
  ]);
  const status = await ui.service.preAnnotationStatus(document.id);
  expect(status).toMatchObject({
    status: "done",
    count: 1,
    model: "anthropic/claude-opus-5-5@anthropic:personal",
  });
  expect(status.fallbackReasons).toHaveLength(2);
});

it("does not fall back on a bad answer and rejects malformed fallback config", async () => {
  const complete = vi.fn(async () => {
    throw new Error("The model answer was not valid JSON.");
  });
  const ui = await setup({ complete, preAnnotation: { fallbackModels: ["other/model"] } });
  const { document } = await ui.ingest();
  await ui.service.settlePreAnnotation();
  expect(complete).toHaveBeenCalledTimes(1);
  expect((await ui.service.preAnnotationStatus(document.id)).status).toBe("failed");
  expect(() =>
    parseDocReviewConfig({ preAnnotation: { fallbackModels: ["no-provider"] } }),
  ).toThrow(/fallbackModels/u);
  expect(parseDocReviewConfig({}).preAnnotation.fallbackModels).toEqual([]);
});
