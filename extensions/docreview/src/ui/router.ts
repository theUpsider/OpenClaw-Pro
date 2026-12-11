import type { IncomingMessage, ServerResponse } from "node:http";
import { DocReviewError } from "../errors.js";
import { REVIEW_UI_PATH, type CreateAnnotationRequest, type DocReviewService } from "../service.js";
import { renderReviewPage } from "./page.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(text);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) {
      throw new DocReviewError("invalid-input", "the request body is too large");
    }
    chunks.push(buffer);
  }
  if (size === 0) {
    return {};
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DocReviewError("invalid-input", "the request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function str(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DocReviewError("invalid-input", field + " is required");
  }
  return value;
}

function annotationRequest(body: Record<string, unknown>): CreateAnnotationRequest {
  const request: CreateAnnotationRequest = {
    documentId: str(body, "documentId"),
    tool: str(body, "tool"),
    origin: "human",
    via: "ui",
  };
  if (typeof body.body === "string") {
    request.body = body.body;
  }
  if (typeof body.quote === "string") {
    request.quote = body.quote;
  }
  if (typeof body.part === "string") {
    request.part = body.part;
  }
  if (typeof body.color === "string") {
    request.color = body.color;
  }
  if (typeof body.severity === "string") {
    request.severity = body.severity;
  }
  if (typeof body.author === "string") {
    request.author = body.author;
  }
  if (typeof body.page === "number") {
    request.page = body.page;
  }
  if (typeof body.start === "number") {
    request.start = body.start;
  }
  if (typeof body.end === "number") {
    request.end = body.end;
  }
  const range = body.range;
  if (typeof range === "object" && range !== null && !Array.isArray(range)) {
    const record = range as Record<string, unknown>;
    if (typeof record.start === "number" && typeof record.end === "number") {
      request.range = { start: record.start, end: record.end };
    }
  }
  const rect = body.rect;
  if (typeof rect === "object" && rect !== null && !Array.isArray(rect)) {
    const record = rect as Record<string, unknown>;
    request.rect = {
      x: Number(record.x),
      y: Number(record.y),
      width: Number(record.width),
      height: Number(record.height),
    };
  }
  const proposal = body.proposal;
  if (typeof proposal === "object" && proposal !== null && !Array.isArray(proposal)) {
    const record = proposal as Record<string, unknown>;
    if (typeof record.replacement === "string") {
      request.proposal = {
        replacement: record.replacement,
        ...(typeof record.note === "string" ? { note: record.note } : {}),
      };
    }
  }
  return request;
}

export type ReviewHttpOptions = { basePath?: string; service: () => DocReviewService };

/**
 * HTTP surface of the OpenReview Control UI page: the page plus the JSON endpoints it uses.
 * Registered with auth "gateway" so the route inherits the gateway token check.
 */
export function createReviewHttpHandler(options: ReviewHttpOptions) {
  const basePath = options.basePath ?? REVIEW_UI_PATH;
  const service = options.service;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    try {
      if (path === basePath || path === basePath + "/") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        sendHtml(res, renderReviewPage({ basePath }));
        return;
      }
      if (!path.startsWith(basePath + "/")) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      const route = path.slice(basePath.length);
      if (route === "/api/documents" && method === "GET") {
        sendJson(res, 200, { documents: await service().listDocuments() });
        return;
      }
      if (route === "/api/review" && method === "GET") {
        const documentId = url.searchParams.get("documentId") ?? "";
        const snapshot = await service().snapshot(documentId);
        const read = await service().readDocument(documentId);
        sendJson(res, 200, {
          ...snapshot,
          ...(read.text === undefined ? {} : { text: read.text }),
          speechMode: await service().speechMode(documentId),
        });
        return;
      }
      if (route === "/api/annotations" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(res, 200, await service().createAnnotation(annotationRequest(body)));
        return;
      }
      if (route === "/api/triage" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await service().triage({
            annotationId: str(body, "annotationId"),
            state: str(body, "state") as "pending" | "accepted" | "rejected" | "edited",
            origin: "human",
            ...(typeof body.body === "string" ? { body: body.body } : {}),
            ...(typeof body.note === "string" ? { note: body.note } : {}),
          }),
        );
        return;
      }
      if (route === "/api/speech-mode" && method === "POST") {
        const body = await readJsonBody(req);
        const mode = body.mode;
        if (mode !== "off" && mode !== "dictation" && mode !== "session") {
          throw new DocReviewError("invalid-input", "mode must be one of off, dictation, session");
        }
        sendJson(
          res,
          200,
          await service().setSpeechMode({ documentId: str(body, "documentId"), mode }),
        );
        return;
      }
      if (route === "/api/writeback" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await service().prepareRevision({ documentId: str(body, "documentId") }),
        );
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "OpenReview request failed";
      sendJson(res, error instanceof DocReviewError && error.code === "not-found" ? 404 : 400, {
        error: message,
      });
    }
  };
}
