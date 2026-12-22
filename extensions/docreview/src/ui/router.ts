import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseExpectation as expectParam } from "../domain/annotations.js";
import { parseDecision } from "../domain/verdict.js";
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

function idsOf(body: Record<string, unknown>): string[] {
  const many = Array.isArray(body.documentIds)
    ? body.documentIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const one = typeof body.documentId === "string" && body.documentId ? [body.documentId] : [];
  const ids = [...new Set([...one, ...many])];
  if (ids.length === 0 || ids.length > 200) {
    throw new Error("name between 1 and 200 documents");
  }
  return ids;
}

async function eachDocument<T>(
  body: Record<string, unknown>,
  run: (documentId: string) => Promise<T>,
): Promise<T[]> {
  const results: T[] = [];
  for (const documentId of idsOf(body)) {
    results.push(await run(documentId));
  }
  return results;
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

export type ReviewHttpOptions = {
  basePath?: string;
  editorPath?: string;
  service: () => DocReviewService;
};

/**
 * Standalone OpenReview HTTP surface: the page plus the JSON endpoints it uses.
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
        // ?review= is an alias for the canonical ?documentId= deep link; both name
        // the document a review is addressed by.
        const requestedId =
          url.searchParams.get("documentId") || url.searchParams.get("review") || "";
        sendHtml(
          res,
          renderReviewPage({
            basePath,
            editorScript: await readFile(
              options.editorPath ?? new URL("./editor.js", import.meta.url),
              "utf8",
            ),
            ...(requestedId ? { initialDocumentId: requestedId } : {}),
          }),
        );
        return;
      }
      if (!path.startsWith(basePath + "/")) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      const route = path.slice(basePath.length);
      if (route === "/api/documents" && method === "GET") {
        // Rows carry counts, the derived review state, title, context and delivery line.
        sendJson(res, 200, { documents: await service().listDocuments() });
        return;
      }
      if (route === "/api/changes" && method === "GET") {
        sendJson(res, 200, await service().changes(url.searchParams.get("documentId") ?? ""));
        return;
      }
      if (route === "/api/documents/archived" && method === "GET") {
        sendJson(res, 200, await service().archived());
        return;
      }
      const lifecycle: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
        "/api/review/accept": async (body) => ({
          results: await eachDocument(body, (documentId) =>
            service().accept({
              documentId,
              ...(typeof body.revisionId === "string" ? { revisionId: body.revisionId } : {}),
            }),
          ),
        }),
        "/api/review/return": async (body) => ({
          results: await eachDocument(body, (documentId) =>
            service().returnDocument({
              documentId,
              ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
            }),
          ),
        }),
        "/api/review/reopen": async (body) => ({
          results: await eachDocument(body, (documentId) => service().reopen({ documentId })),
        }),
        "/api/review/release": async (body) =>
          service().release({
            documentId: str(body, "documentId"),
            revisionId: str(body, "revisionId"),
            sha256: str(body, "sha256"),
          }),
        "/api/review/withdraw": async (body) => ({
          results: await eachDocument(body, (documentId) => service().withdraw({ documentId })),
        }),
        "/api/review/incorporate": async (body) =>
          service().incorporate({
            documentId: str(body, "documentId"),
            accept: body.accept === true,
          }),
        "/api/feedback/retry": async (body) => ({
          feedback: await service().retryFeedback({ deliveryId: str(body, "deliveryId") }),
        }),
        "/api/documents/archive": async (body) => service().archive({ documentIds: idsOf(body) }),
        "/api/changes/revert": async (body) =>
          service().revertChanges({
            documentId: str(body, "documentId"),
            revisionId: str(body, "revisionId"),
            indexes: Array.isArray(body.indexes)
              ? body.indexes.filter((index): index is number => Number.isInteger(index))
              : [],
          }),
        "/api/documents/restore": async (body) =>
          service().restore({ documentId: str(body, "documentId") }),
      };
      const action = method === "POST" ? lifecycle[route] : undefined;
      if (action) {
        sendJson(res, 200, await action(await readJsonBody(req)));
        return;
      }
      if (route === "/api/ingest" && method === "POST") {
        // The page opens a review for a file inside the configured roots; the
        // same resolveWithinRoots check as chat ingress refuses everything else
        // with a named error.
        const body = await readJsonBody(req);
        const { document, revision } = await service().ingestFromPath({ path: str(body, "path") });
        sendJson(res, 200, {
          documentId: document.id,
          name: document.name,
          revisionId: revision.id,
        });
        return;
      }
      if (route === "/api/review" && method === "GET") {
        const documentId = url.searchParams.get("documentId") ?? "";
        const snapshot = await service().snapshot(documentId);
        const { text, pages, preview, previewError, currentRevision, origin } =
          await service().readDocument(documentId, true);
        if (snapshot.revisionId !== currentRevision.id) {
          sendJson(res, 409, { error: "Revision changed. Reload the review." });
          return;
        }
        sendJson(res, 200, {
          ...snapshot,
          text,
          pages,
          preview,
          previewError,
          currentRevision,
          origin,
        });
        return;
      }
      if (route === "/api/page" && method === "GET") {
        const width = url.searchParams.get("width");
        sendJson(
          res,
          200,
          await service().renderPage({
            documentId: url.searchParams.get("documentId") ?? "",
            page: Number(url.searchParams.get("page")),
            ...(width === null ? {} : { width: Number(width) }),
          }),
        );
        return;
      }
      if (route === "/api/annotations" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(res, 200, await service().createAnnotation(annotationRequest(body)));
        return;
      }
      if (route === "/api/annotations/update" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await service().updateAnnotation({
            annotationId: str(body, "annotationId"),
            patch: body.patch,
            ...expectParam(body.expect),
            origin: "human",
          }),
        );
        return;
      }
      if (route === "/api/annotations/bulk" && method === "POST") {
        const body = await readJsonBody(req);
        const changes = Array.isArray(body.changes) ? body.changes : [];
        sendJson(
          res,
          200,
          await service().bulkUpdate({
            documentId: str(body, "documentId"),
            changes: changes.map((entry: unknown) => {
              const change = (entry && typeof entry === "object" ? entry : {}) as Record<
                string,
                unknown
              >;
              return Object.assign(
                {
                  annotationId: typeof change.annotationId === "string" ? change.annotationId : "",
                  patch: change.patch,
                },
                expectParam(change.expect),
              );
            }),
            origin: "human",
          }),
        );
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
            ...(typeof body.baseBody === "string" ? { baseBody: body.baseBody } : {}),
            ...(typeof body.note === "string" ? { note: body.note } : {}),
          }),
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
      if (route === "/api/verdict" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await service().recordVerdict({
            documentId: str(body, "documentId"),
            decision: parseDecision(body.decision),
            ...(body.acknowledgedOpenAnnotations === true
              ? { acknowledgedOpenAnnotations: true }
              : {}),
            ...(typeof body.note === "string" ? { note: body.note } : {}),
            ...(typeof body.feedback === "string" ? { feedback: body.feedback } : {}),
          }),
        );
        return;
      }
      if (route === "/api/export" && method === "GET") {
        const documentId = url.searchParams.get("documentId") ?? "";
        const format = url.searchParams.get("format") ?? "markdown";
        if (format !== "markdown" && format !== "json") {
          throw new DocReviewError("invalid-input", "format must be one of markdown, json");
        }
        sendJson(res, 200, await service().exportReview({ documentId, format }));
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
