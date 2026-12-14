import { ErrorCodes, errorShape } from "openclaw/plugin-sdk/gateway-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { AnnotationOrigin, ResolutionState, TriageState } from "./domain/model.js";
import {
  parseSpeechMode,
  type SpeechGranularity,
  type SpeechMarkRef,
  type SpeechSegment,
} from "./domain/speech.js";
import type { VerdictDecision } from "./domain/verdict.js";
import { docReviewErrorMessage } from "./errors.js";
import { asRecord } from "./json.js";
import { renderMarkdownPreview } from "./markdown-preview.js";
import type { CreateAnnotationRequest, DocReviewService } from "./service.js";

function paramsOf(params: unknown): Record<string, unknown> {
  return asRecord(params) ?? {};
}

function stringParam(params: Record<string, unknown>, field: string): string {
  const value = params[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} is required`);
  }
  return value;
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
    run: (params: Record<string, unknown>) => Promise<unknown>,
  ): void => {
    api.registerGatewayMethod(
      method,
      async ({ params, respond }) => {
        try {
          respond(true, await run(paramsOf(params)));
        } catch (error) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, docReviewErrorMessage(error)),
          );
        }
      },
      { scope },
    );
  };

  const read = (method: string, run: (params: Record<string, unknown>) => Promise<unknown>) =>
    register("operator.read", method, run);
  const write = (method: string, run: (params: Record<string, unknown>) => Promise<unknown>) =>
    register("operator.write", method, run);

  read("docreview.documents.list", async () => ({ documents: await service().listDocuments() }));
  read("docreview.status", async (params) => service().status(stringParam(params, "documentId")));
  read("docreview.document.read", async (params) => {
    const documentRead = await service().readDocument(stringParam(params, "documentId"));
    return {
      ...documentRead,
      ...(documentRead.text === undefined
        ? {}
        : { previewHtml: renderMarkdownPreview(documentRead.text) }),
    };
  });
  read("docreview.annotations.list", async (params) => {
    const documentId = stringParam(params, "documentId");
    return { documentId, annotations: await service().listAnnotations(documentId) };
  });
  read("docreview.review.snapshot", async (params) =>
    service().snapshot(stringParam(params, "documentId")),
  );
  read("docreview.speech.mode.get", async (params) => {
    const documentId = stringParam(params, "documentId");
    return { documentId, mode: await service().speechMode(documentId) };
  });

  write("docreview.document.ingest", async (params) => {
    const path = stringParam(params, "path");
    return service().ingestFromPath({
      path,
      ...(typeof params.kind === "string" ? { kind: params.kind as "path" } : {}),
      ...(typeof params.reference === "string" ? { reference: params.reference } : {}),
    });
  });
  write("docreview.annotations.create", async (params) =>
    service().createAnnotation(params as unknown as CreateAnnotationRequest),
  );
  write("docreview.annotations.triage", async (params) =>
    service().triage({
      annotationId: stringParam(params, "annotationId"),
      state: stringParam(params, "state") as TriageState,
      origin: (params.origin === "agent" ? "agent" : "human") as AnnotationOrigin,
      ...(typeof params.note === "string" ? { note: params.note } : {}),
      ...(typeof params.body === "string" ? { body: params.body } : {}),
      ...(typeof params.by === "string" ? { by: params.by } : {}),
    }),
  );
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
  write("docreview.ingest.link", async (params) => {
    const path = stringParam(params, "path");
    return service().ingestFromChat({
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
          asRecord(entry) !== undefined &&
          typeof (entry as { channel?: unknown }).channel === "string" &&
          typeof (entry as { address?: unknown }).address === "string",
      ),
      supportedChannels,
      ...(typeof params.note === "string" ? { note: params.note } : {}),
    });
  });
}
