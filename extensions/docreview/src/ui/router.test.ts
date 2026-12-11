import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocReviewService } from "../service.js";
import { createReviewHttpHandler } from "./router.js";

const BASE = "/plugins/docreview";

function makeRequest(method: string, url: string, body?: unknown): IncomingMessage {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk;
      }
    },
  } as unknown as IncomingMessage;
}

function makeResponse(): {
  res: ServerResponse;
  body: () => string;
  json: () => unknown;
  status: () => number;
} {
  let statusCode = 0;
  const chunks: string[] = [];
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(text?: string) {
      chunks.push(text ?? "");
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    body: () => chunks.join(""),
    json: () => JSON.parse(chunks.join("")) as unknown,
    status: () => statusCode,
  };
}

describe("OpenReview Control UI route", () => {
  let root: string;
  let service: DocReviewService;
  let documentId: string;
  let handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;

  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-ui-"));
    root = path.join(base, "root");
    await fs.mkdir(root, { recursive: true });
    const file = path.join(root, "notes.txt");
    await fs.writeFile(file, "Der Vertrag laeuft bis Dezember.\n");
    service = new DocReviewService({
      dataDir: path.join(base, "store"),
      fileRoots: [root],
      now: () => new Date("2026-12-11T10:00:00Z"),
    });
    await service.init();
    const ingested = await service.ingestFromPath({ path: file, kind: "path" });
    documentId = ingested.document.id;
    handler = createReviewHttpHandler({ basePath: BASE, service: () => service });
  });

  afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  const call = async (method: string, url: string, body?: unknown) => {
    const response = makeResponse();
    await handler(makeRequest(method, url, body), response.res);
    return response;
  };

  it("serves the page with the first tool wave and the speech toggle", async () => {
    const response = await call("GET", BASE + "/");
    expect(response.status()).toBe(200);
    expect(response.body()).toContain("OpenReview");
    expect(response.body()).toContain('data-tool="highlight"');
    expect(response.body()).toContain('id="speech"');
    expect(response.body()).toContain("__OPENREVIEW_BASE__");
  });

  it("lists documents and reads one review with its speech mode", async () => {
    const list = await call("GET", BASE + "/api/documents");
    expect((list.json() as { documents: unknown[] }).documents).toHaveLength(1);
    const review = await call("GET", BASE + "/api/review?documentId=" + documentId);
    const payload = review.json() as { text: string; annotations: unknown[]; speechMode: string };
    expect(payload.text).toContain("Der Vertrag");
    expect(payload.annotations).toHaveLength(0);
    expect(payload.speechMode).toBe("off");
  });

  it("creates an annotation from the page and stores the speech mode", async () => {
    const created = await call("POST", BASE + "/api/annotations", {
      documentId,
      tool: "comment",
      body: "Bitte pruefen",
      quote: "laeuft",
      range: { start: 12, end: 18 },
      proposal: { replacement: "endet" },
    });
    expect(created.status()).toBe(200);
    const review = await call("GET", BASE + "/api/review?documentId=" + documentId);
    expect((review.json() as { annotations: unknown[] }).annotations).toHaveLength(1);
    const mode = await call("POST", BASE + "/api/speech-mode", { documentId, mode: "dictation" });
    expect(mode.status()).toBe(200);
    const after = await call("GET", BASE + "/api/review?documentId=" + documentId);
    expect((after.json() as { speechMode: string }).speechMode).toBe("dictation");
  });

  it("runs write-back from the page", async () => {
    await call("POST", BASE + "/api/annotations", {
      documentId,
      tool: "comment",
      body: "Bitte pruefen",
      quote: "laeuft",
      range: { start: 12, end: 18 },
      proposal: { replacement: "endet" },
    });
    const before = await call("GET", BASE + "/api/review?documentId=" + documentId);
    const annotationId = (before.json() as { annotations: { id: string }[] }).annotations[0]
      ?.id as string;
    await call("POST", BASE + "/api/triage", { annotationId, state: "accepted" });
    const revision = await call("POST", BASE + "/api/writeback", { documentId });
    expect(revision.status()).toBe(200);
    const payload = revision.json() as { appliedAnnotationIds: string[] };
    expect(payload.appliedAnnotationIds).toContain(annotationId);
  });
});
