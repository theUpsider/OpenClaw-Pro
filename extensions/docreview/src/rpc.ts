import { ErrorCodes, errorShape } from "openclaw/plugin-sdk/gateway-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseExpectation as expectParam } from "./domain/annotations.js";
import {
  ANNOTATION_ORIGINS,
  ANNOTATION_VIA,
  type AnnotationOrigin,
  type ResolutionState,
  type TriageState,
} from "./domain/model.js";
import {
  parseSpeechMode,
  type SpeechGranularity,
  type SpeechMarkRef,
  type SpeechSegment,
} from "./domain/speech.js";
import type { VerdictDecision } from "./domain/verdict.js";
import { DocReviewError, docReviewErrorMessage } from "./errors.js";
import { ingestOrigin } from "./origin.js";
import type { CreateAnnotationRequest, DocReviewService } from "./service.js";
import type { IngestOrigin } from "./store.js";

type GatewayClient = Parameters<
  Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]
>[0]["client"];
type Method = (params: Record<string, unknown>, client: GatewayClient) => Promise<unknown>;

function gatewayOrigin(params: Record<string, unknown>, client: GatewayClient): IngestOrigin {
  const internal = client?.internal;
  // Only the in-process Workboard bridge may supply card context. Wire parameters
  // are not evidence of the session that sent the request.
  if (internal?.pluginRuntimeOwnerId === "workboard") {
    const origin = asOptionalRecord(params.origin) ?? {};
    return ingestOrigin(
      {
        agentId: optionalStringParam(origin, "agentId"),
        sessionKey: optionalStringParam(origin, "sessionKey"),
      },
      optionalStringParam(origin, "cardId"),
    );
  }
  return ingestOrigin(internal?.agentToolCaller ?? internal?.agentRuntimeIdentity);
}

function paramsOf(params: unknown): Record<string, unknown> {
  return asOptionalRecord(params) ?? {};
}

function stringParam(params: Record<string, unknown>, field: string): string {
  const value = params[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} is required`);
  }
  return value;
}

function optionalStringParam(params: Record<string, unknown>, field: string): string | undefined {
  const value = params[field];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function annotationRequest(params: Record<string, unknown>): CreateAnnotationRequest {
  const request: CreateAnnotationRequest = {
    documentId: stringParam(params, "documentId"),
    tool: stringParam(params, "tool"),
  };
  for (const key of [
    "body",
    "color",
    "stamp",
    "quote",
    "part",
    "severity",
    "author",
    "agentRunId",
    "at",
  ] as const) {
    const value = params[key];
    if (value !== undefined) {
      if (typeof value !== "string") {
        throw new Error(`${key} must be a string`);
      }
      request[key] = value;
    }
  }
  if (params.general !== undefined) {
    if (typeof params.general !== "boolean") {
      throw new Error("general must be a boolean");
    }
    request.general = params.general;
  }
  if (params.origin !== undefined) {
    const origin = ANNOTATION_ORIGINS.find((value) => value === params.origin);
    if (!origin) {
      throw new Error("invalid annotation origin");
    }
    request.origin = origin;
  }
  if (params.via !== undefined) {
    const via = ANNOTATION_VIA.find((value) => value === params.via);
    if (!via) {
      throw new Error("invalid annotation via");
    }
    request.via = via;
  }
  const number = (value: unknown, field: string): number => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`${field} must be a finite number`);
    }
    return value;
  };
  for (const key of ["page", "start", "end"] as const) {
    if (params[key] !== undefined) {
      request[key] = number(params[key], key);
    }
  }
  if (params.range !== undefined) {
    const range = asOptionalRecord(params.range);
    request.range = {
      start: number(range?.start, "range.start"),
      end: number(range?.end, "range.end"),
    };
  }
  if (params.rect !== undefined) {
    const rect = asOptionalRecord(params.rect);
    request.rect = {
      x: number(rect?.x, "rect.x"),
      y: number(rect?.y, "rect.y"),
      width: number(rect?.width, "rect.width"),
      height: number(rect?.height, "rect.height"),
    };
  }
  if (params.quadPoints !== undefined) {
    if (!Array.isArray(params.quadPoints)) {
      throw new Error("quadPoints must be an array");
    }
    request.quadPoints = params.quadPoints.map((value) => number(value, "quadPoints"));
  }
  if (params.proposal !== undefined) {
    const proposal = asOptionalRecord(params.proposal);
    if (
      typeof proposal?.replacement !== "string" ||
      (proposal.note !== undefined && typeof proposal.note !== "string")
    ) {
      throw new Error("invalid annotation proposal");
    }
    request.proposal = {
      replacement: proposal.replacement,
      ...(proposal.note === undefined ? {} : { note: proposal.note }),
    };
  }
  return request;
}

/**
 * Canonical base64 in, bytes out. A value that does not decode back to the exact
 * string it came from is refused by name, so a mangled upload cannot silently ingest
 * different bytes than the caller sent.
 */
function bytesParam(params: Record<string, unknown>, field: string): Uint8Array {
  const value = stringParam(params, field);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error(`${field} must be canonical base64`);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new Error(`${field} must be canonical base64`);
  }
  if (bytes.byteLength === 0) {
    throw new Error(`${field} must carry bytes`);
  }
  return new Uint8Array(bytes);
}

/**
 * Gateway methods for the Control UI. Read methods need `operator.read`, everything that
 * writes needs `operator.write`, so a read-only connection cannot triage or decide.
 */
export function registerDocReviewMethods(
  api: OpenClawPluginApi,
  service: () => DocReviewService,
): void {
  const register = (
    scope: "operator.read" | "operator.write",
    method: string,
    run: Method,
  ): void => {
    api.registerGatewayMethod(
      method,
      async ({ params, respond, client }) => {
        try {
          respond(true, await run(paramsOf(params), client));
        } catch (error) {
          // The review error code travels to trusted consumers (the Workboard
          // attachment sync), which must tell "not reviewable" from "failed".
          const opts =
            error instanceof DocReviewError
              ? { details: { docReviewCode: error.code } }
              : undefined;
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, docReviewErrorMessage(error), opts),
          );
        }
      },
      { scope },
    );
  };

  const read = (method: string, run: Method) => register("operator.read", method, run);
  const write = (method: string, run: Method) => register("operator.write", method, run);

  read("docreview.documents.list", async () => ({ documents: await service().listDocuments() }));
  read("docreview.status", async (params) => service().status(stringParam(params, "documentId")));
  read("docreview.document.read", async (params) =>
    service().readDocument(stringParam(params, "documentId"), true),
  );
  read("docreview.document.page", async (params) =>
    service().renderPage({
      documentId: stringParam(params, "documentId"),
      page: Number(params.page),
      ...(params.width === undefined ? {} : { width: Number(params.width) }),
    }),
  );
  read("docreview.annotations.list", async (params) => {
    const documentId = stringParam(params, "documentId");
    return { documentId, annotations: await service().listAnnotations(documentId) };
  });
  read("docreview.review.snapshot", async (params) =>
    service().snapshot(stringParam(params, "documentId")),
  );
  read("docreview.preannotation.status", async (params) =>
    service().preAnnotationStatus(stringParam(params, "documentId")),
  );
  read("docreview.speech.mode.get", async (params) => {
    const documentId = stringParam(params, "documentId");
    return { documentId, mode: await service().speechMode(documentId) };
  });

  write("docreview.document.ingest", async (params, client) => {
    const origin = gatewayOrigin(params, client);
    const path = stringParam(params, "path");
    const reference = optionalStringParam(params, "reference");
    const idempotencyKey = optionalStringParam(params, "idempotencyKey");
    if (idempotencyKey) {
      // An explicit key opts the caller into the content-addressed ingest: the same key
      // re-enters the same document instead of creating a second one.
      return service().ingestFromPathIdempotent({
        origin,
        path,
        ...(reference ? { reference } : {}),
        idempotencyKey,
      });
    }
    return service().ingestFromPath({
      origin,
      path,
      ...(typeof params.kind === "string" ? { kind: params.kind as "path" } : {}),
      ...(reference ? { reference } : {}),
    });
  });
  write("docreview.document.ingestBytes", async (params, client) => {
    const origin = gatewayOrigin(params, client);
    const name = stringParam(params, "name");
    const bytes = bytesParam(params, "contentBase64");
    const declaredMime = optionalStringParam(params, "declaredMime");
    const reference = optionalStringParam(params, "reference");
    const idempotencyKey = optionalStringParam(params, "idempotencyKey");
    return service().ingestBytesIdempotent({
      origin,
      name,
      bytes,
      ...(declaredMime ? { declaredMime } : {}),
      ...(reference ? { reference } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  });
  write("docreview.ingest.card", async (params, client) => {
    const origin = gatewayOrigin(params, client);
    if (!origin.cardId) {
      throw new Error("A Workboard review request is required");
    }
    await service().linkIngestCard(stringParam(params, "documentId"), origin);
    return { linked: true };
  });
  write("docreview.annotations.create", async (params) =>
    service().createAnnotation(annotationRequest(params)),
  );
  write("docreview.annotations.triage", async (params) =>
    service().triage({
      annotationId: stringParam(params, "annotationId"),
      state: stringParam(params, "state") as TriageState,
      origin: (params.origin === "agent" ? "agent" : "human") as AnnotationOrigin,
      ...(typeof params.note === "string" ? { note: params.note } : {}),
      ...(typeof params.body === "string" ? { body: params.body } : {}),
      ...(typeof params.baseBody === "string" ? { baseBody: params.baseBody } : {}),
      ...(typeof params.by === "string" ? { by: params.by } : {}),
    }),
  );
  write("docreview.annotations.update", async (params) =>
    service().updateAnnotation({
      annotationId: stringParam(params, "annotationId"),
      patch: params.patch,
      ...expectParam(params.expect),
      ...(typeof params.by === "string" ? { by: params.by } : {}),
      origin: (params.origin === "agent" ? "agent" : "human") as AnnotationOrigin,
    }),
  );
  write("docreview.annotations.bulk", async (params) =>
    service().bulkUpdate({
      documentId: stringParam(params, "documentId"),
      changes: Array.isArray(params.changes)
        ? params.changes.map((entry) => {
            const change = asOptionalRecord(entry) ?? {};
            return {
              annotationId: typeof change.annotationId === "string" ? change.annotationId : "",
              patch: change.patch,
              ...expectParam(change.expect),
            };
          })
        : [],
      ...(typeof params.by === "string" ? { by: params.by } : {}),
      origin: (params.origin === "agent" ? "agent" : "human") as AnnotationOrigin,
    }),
  );
  write("docreview.annotations.dictate", async (params) => {
    const via = params.via;
    if (via !== "dictation" && via !== "session-audio") {
      throw new Error("via must be one of dictation, session-audio");
    }
    const range = asOptionalRecord(params.range);
    return service().dictate({
      documentId: stringParam(params, "documentId"),
      segmentId: stringParam(params, "segmentId"),
      text: stringParam(params, "text"),
      via,
      ...(typeof params.annotationId === "string" ? { annotationId: params.annotationId } : {}),
      ...(params.general === true ? { general: true } : {}),
      ...(typeof params.quote === "string" ? { quote: params.quote } : {}),
      ...(typeof range?.start === "number" && typeof range.end === "number"
        ? { range: { start: range.start, end: range.end } }
        : {}),
      ...(typeof params.part === "string" ? { part: params.part } : {}),
      ...(typeof params.start === "number" ? { start: params.start } : {}),
      ...(typeof params.end === "number" ? { end: params.end } : {}),
      ...(typeof params.capturedAt === "string" ? { capturedAt: params.capturedAt } : {}),
    });
  });
  write("docreview.annotations.reply", async (params) =>
    service().reply({
      annotationId: stringParam(params, "annotationId"),
      body: stringParam(params, "body"),
      origin: (params.origin === "agent" ? "agent" : "human") as AnnotationOrigin,
      ...(typeof params.author === "string" ? { author: params.author } : {}),
    }),
  );
  write("docreview.annotations.resolve", async (params) =>
    service().resolve({
      annotationId: stringParam(params, "annotationId"),
      resolution: (params.resolution === "done" ? "done" : "open") as ResolutionState,
      origin: (params.origin === "agent" ? "agent" : "human") as AnnotationOrigin,
      ...(typeof params.note === "string" ? { note: params.note } : {}),
      ...(typeof params.by === "string" ? { by: params.by } : {}),
    }),
  );
  write("docreview.verdict.record", async (params) =>
    service().recordVerdict({
      documentId: stringParam(params, "documentId"),
      decision: stringParam(params, "decision") as VerdictDecision,
      ...(typeof params.decidedBy === "string" ? { decidedBy: params.decidedBy } : {}),
      ...(params.acknowledgedOpenAnnotations === true ? { acknowledgedOpenAnnotations: true } : {}),
      ...(typeof params.note === "string" ? { note: params.note } : {}),
      ...(typeof params.feedback === "string" ? { feedback: params.feedback } : {}),
    }),
  );
  write("docreview.revision.prepare", async (params) =>
    service().prepareRevision({
      documentId: stringParam(params, "documentId"),
      ...(typeof params.author === "string" ? { author: params.author } : {}),
      ...(typeof params.note === "string" ? { note: params.note } : {}),
    }),
  );
  write("docreview.speech.record", async (params) =>
    service().recordSpeech({
      documentId: stringParam(params, "documentId"),
      segments: Array.isArray(params.segments) ? (params.segments as SpeechSegment[]) : [],
      ...(Array.isArray(params.marks) ? { marks: params.marks as SpeechMarkRef[] } : {}),
      ...(typeof params.granularity === "string"
        ? { granularity: params.granularity as SpeechGranularity }
        : {}),
      ...(typeof params.retentionDays === "number" ? { retentionDays: params.retentionDays } : {}),
      ...(typeof params.audioPath === "string" ? { audioPath: params.audioPath } : {}),
    }),
  );
  write("docreview.ingest.link", async (params, client) => {
    const origin = gatewayOrigin(params, client);
    const path = stringParam(params, "path");
    return service().ingestFromChat({
      origin,
      path,
      ...(typeof params.reference === "string" ? { reference: params.reference } : {}),
    });
  });
  write("docreview.speech.mode.set", async (params) => {
    const mode = parseSpeechMode(params.mode);
    if (!mode) {
      throw new Error("mode must be one of off, dictation, session");
    }
    return service().setSpeechMode({ documentId: stringParam(params, "documentId"), mode });
  });
  write("docreview.speech.prune", async (params) =>
    service().enforceSpeechRetention(stringParam(params, "documentId")),
  );
  write("docreview.writeback.copy", async (params) =>
    service().prepareRevision({
      documentId: stringParam(params, "documentId"),
      ...(typeof params.author === "string" ? { author: params.author } : {}),
      ...(typeof params.note === "string" ? { note: params.note } : {}),
    }),
  );
  // One-click review lifecycle (domain/status.ts): every action answers the new state.
  const documentIds = (params: Record<string, unknown>): string[] => {
    const many = Array.isArray(params.documentIds)
      ? params.documentIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    const one = optionalStringParam(params, "documentId");
    const ids = [...new Set(one ? [one, ...many] : many)];
    if (ids.length === 0) {
      throw new Error("documentId or documentIds is required");
    }
    if (ids.length > 200) {
      throw new Error("at most 200 documents per action");
    }
    return ids;
  };
  const each = async (
    params: Record<string, unknown>,
    run: (documentId: string) => Promise<unknown>,
  ) => {
    const results = [];
    for (const documentId of documentIds(params)) {
      results.push(await run(documentId));
    }
    return { results };
  };
  write("docreview.review.accept", async (params) =>
    each(params, (documentId) =>
      service().accept({
        documentId,
        ...(typeof params.revisionId === "string" ? { revisionId: params.revisionId } : {}),
      }),
    ),
  );
  write("docreview.review.return", async (params) =>
    each(params, (documentId) =>
      service().returnDocument({
        documentId,
        ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
      }),
    ),
  );
  write("docreview.review.reopen", async (params) =>
    each(params, (documentId) => service().reopen({ documentId })),
  );
  write("docreview.review.release", async (params) =>
    service().release({
      documentId: stringParam(params, "documentId"),
      revisionId: stringParam(params, "revisionId"),
      sha256: stringParam(params, "sha256"),
    }),
  );
  write("docreview.review.withdraw", async (params) =>
    each(params, (documentId) => service().withdraw({ documentId })),
  );
  write("docreview.review.incorporate", async (params) =>
    service().incorporate({
      documentId: stringParam(params, "documentId"),
      requestId: params.requestId === undefined ? undefined : stringParam(params, "requestId"),
      revisionId: params.revisionId === undefined ? undefined : stringParam(params, "revisionId"),
      cancelRequestId:
        params.cancelRequestId === undefined ? undefined : stringParam(params, "cancelRequestId"),
      accept: params.accept === true,
    }),
  );
  write("docreview.feedback.retry", async (params) => ({
    feedback: await service().retryFeedback({ deliveryId: stringParam(params, "deliveryId") }),
  }));
  write("docreview.documents.archive", async (params) =>
    service().archive({
      documentIds: documentIds(params),
      ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
    }),
  );
  write("docreview.documents.restore", async (params) =>
    service().restore({ documentId: stringParam(params, "documentId") }),
  );
  read("docreview.documents.archived", async () => service().archived());
  read("docreview.documents.attention", async () => service().attention());
  read("docreview.revision.changes", async (params) =>
    service().changes(stringParam(params, "documentId")),
  );
  write("docreview.revision.revertChanges", async (params) =>
    service().revertChanges({
      documentId: stringParam(params, "documentId"),
      revisionId: stringParam(params, "revisionId"),
      indexes: Array.isArray(params.indexes)
        ? params.indexes.filter((index): index is number => Number.isInteger(index))
        : [],
    }),
  );
  write("docreview.preannotation.run", async (params) =>
    service().requestPreAnnotation(stringParam(params, "documentId")),
  );
  write("docreview.export", async (params) =>
    service().exportReview({
      documentId: stringParam(params, "documentId"),
      format: params.format === "json" ? "json" : "markdown",
    }),
  );
  write("docreview.feedback.preview", async (params) =>
    service().feedback({
      documentId: stringParam(params, "documentId"),
      ...(typeof params.note === "string" ? { note: params.note } : {}),
    }),
  );
  write("docreview.delivery.plan", async (params) => {
    const recipients = Array.isArray(params.recipients) ? params.recipients : [];
    const supportedChannels = Array.isArray(params.supportedChannels)
      ? params.supportedChannels.filter((channel): channel is string => typeof channel === "string")
      : [];
    return service().deliveryPlan({
      documentId: stringParam(params, "documentId"),
      recipients: recipients.filter(
        (entry): entry is { channel: string; address: string } =>
          asOptionalRecord(entry) !== undefined &&
          typeof (entry as { channel?: unknown }).channel === "string" &&
          typeof (entry as { address?: unknown }).address === "string",
      ),
      supportedChannels,
      ...(typeof params.note === "string" ? { note: params.note } : {}),
    });
  });
}
