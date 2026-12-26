import fsp from "node:fs/promises";
import nodePath from "node:path";
import { parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { validateOutcomes, type AgentRevision } from "./agent-revision.js";
import {
  archivedDocumentDir,
  archiveDocuments,
  findArchivedRecord,
  listArchived,
  restoreDocument,
  withHygieneLock,
  type ArchivedDocument,
} from "./archive.js";
import { DEFAULT_AUTHOR, DEFAULT_PRE_ANNOTATION, type DocReviewConfig } from "./config.js";
import {
  countByTriage,
  createAnnotation,
  dictateIntoAnnotation,
  editAnnotation,
  findCongruent,
  isEmptySpan,
  parsePatch,
  replyToAnnotation,
  setResolution,
  triageAnnotation,
  updateAnnotation,
  type AnnotationExpectation,
} from "./domain/annotations.js";
import { newId } from "./domain/ids.js";
import {
  contributesToRevision,
  isDeleted,
  isOpen,
  liveAnnotations,
  type Annotation,
  type AnnotationAnchor,
  type AnnotationOrigin,
  type AnnotationSeverity,
  type AnnotationTool,
  type ResolutionState,
  type TriageState,
} from "./domain/model.js";
import {
  buildFeedbackText,
  planDelivery,
  renderReviewMarkdown,
  type DeliveryPlan,
  type DeliveryRecipient,
  type ReviewSnapshot,
} from "./domain/review.js";
import { offsetMsAt } from "./domain/session.js";
import {
  alignSpeechToMarks,
  isSpeechDebris,
  stripTimestampMarkers,
  type SpeechGranularity,
  type SpeechMarkRef,
  type SpeechMode,
  type SpeechSegment,
} from "./domain/speech.js";
import {
  deriveStatus,
  effectiveVerdict,
  latestIncorporation,
  type DocumentStatus,
  type LifecycleEntry,
  type NotAcceptedReason,
  type RevisionFacts,
} from "./domain/status.js";
import { createVerdict, type Verdict, type VerdictDecision } from "./domain/verdict.js";
import { DocReviewError, docReviewErrorMessage } from "./errors.js";
import {
  FeedbackOutbox,
  feedbackId,
  summarizeFeedback,
  type FeedbackOutcome,
  type FeedbackRecord,
  type FeedbackSummary,
} from "./feedback.js";
import {
  applyDocxAnnotations,
  DOCX_DOCUMENT_PART,
  extractDocxText,
  extractFromXml,
  loadZip,
} from "./formats/docx.js";
import { pdfLayer, type PdfSpan } from "./formats/pdf-layer.js";
import { annotatePdf, readPdf, renderPdfPage, type PdfPageSize } from "./formats/pdf.js";
import type { PreviewNode } from "./formats/preview.js";
import {
  applyTextEdits,
  changeBlocks,
  revertChanges,
  unifiedDiff,
  type ChangeBlock,
  type TextEdit,
} from "./formats/text.js";
import { sha256Hex } from "./hash.js";
import { decodeText, resolveWithinRoots, sniffFormat, type DocumentFormat } from "./ingress.js";
import { asNonEmptyString } from "./json.js";
import {
  cleanFileName,
  mailDraftOf,
  type MailDraft,
  displayTitle,
  feedbackCardText,
  feedbackWakeText,
  isTechnicalAttachment,
  type CardFacts,
  type CardFactsPort,
  type CardFeedbackInput,
  type FeedbackPorts,
} from "./lifecycle.js";
import {
  PreAnnotator,
  type PreAnnotationCompletion,
  type PreAnnotationSource,
  type PreAnnotationState,
} from "./preannotation.js";
import {
  DocReviewStore,
  reviewOrigin,
  type DocumentRecord,
  type RevisionRecord,
  type SpeechSessionRecord,
  type DocumentSourceKind,
  type IngestOrigin,
} from "./store.js";
import {
  createDocReviewTools,
  type CreateAnnotationRequest,
  type TriageRequest,
  type VerdictRequest,
} from "./tools.js";

const TEXT_FORMATS = new Set<DocumentFormat>(["text", "markdown", "latex"]);

export type { CreateAnnotationRequest };

/** Standalone HTTP mount point (see registerHttpRoute in index.ts). */
export const REVIEW_UI_PATH = "/plugins/docreview";

export type DocReviewServiceOptions = Partial<DocReviewConfig> & {
  dataDir: string;
  controlUiBasePath?: string;
  /** The model call for automatic pre-review; absent means "unavailable", never a silent skip. */
  complete?: PreAnnotationCompletion;
  /** The plugin's background context; pre-review runs there, never in the triggering request. */
  background?: <T>(run: () => T) => T;
  log?: (message: string) => void;
  /** Workboard facts of the cards documents came from; absent means "not technical". */
  cards?: CardFactsPort;
  /** How the reviewer's result reaches the creator (card booking, session wake). */
  feedback?: FeedbackPorts;
  /** Hours an accepted document stays under "Erledigt" before it is archived (tests only). */
  autoArchiveHours?: number;
  /** Seconds before the creator is told; until then the accept can be withdrawn (tests only). */
  feedbackGraceSeconds?: number;
};

export const DEFAULT_AUTO_ARCHIVE_HOURS = 24;
export const DEFAULT_FEEDBACK_GRACE_SECONDS = 60;

/** One row of the document list: identity, counts and the derived review state. */
export type DocumentListRow = {
  id: string;
  name: string;
  format: DocumentFormat;
  createdAt: string;
  revisionId: string;
  annotations: number;
  openAnnotations: number;
  verdicts: number;
  review: DocumentStatus;
  origin: { agentId: string; cardId?: string; fallback: boolean };
  /** A readable title: first heading, else the card title, else a cleaned file name. */
  title: string;
  context: ReviewContext;
  feedback?: FeedbackSummary;
  /** The same document in several formats: every member, and the row that stands for them. */
  formats?: { id: string; format: DocumentFormat }[];
  siblingOf?: string;
  /** Recipients and subject of a mail draft: shown next to "Freigeben und senden". */
  mail?: MailDraft;
};

/** Where a document comes from and why: shown in one line above it. */
export type ReviewContext = {
  agentId: string;
  fallback: boolean;
  cardId?: string;
  cardTitle?: string;
  /** The card's question to the reviewer, verbatim. */
  ask?: string;
  cardLink?: string;
  sessionKey?: string;
  chatLink?: string;
};

/** What every document action answers: the new state and the delivery line. */
export type ReviewActionResult = {
  documentId: string;
  status: DocumentStatus;
  feedback?: FeedbackSummary;
};

/** One spoken segment for a remark: appended to `annotationId`, or a new remark at the anchor. */
export type DictationRequest = Pick<
  CreateAnnotationRequest,
  "documentId" | "general" | "quote" | "range" | "part" | "start" | "end" | "author"
> & {
  annotationId?: string;
  segmentId: string;
  text: string;
  via: "dictation" | "session-audio";
  capturedAt?: string;
};

export type DictationIgnored = { ignored: true };

export type ReviewStatus = {
  documentId: string;
  format: DocumentFormat;
  revisionId: string;
  prepared: boolean;
  preAnnotated: boolean;
  annotations: number;
  triage: Record<TriageState, number>;
  openAnnotations: number;
  verdicts: number;
  preAnnotation: PreAnnotationState;
  review: DocumentStatus;
};

/** An agent may wait this long on "Einarbeiten" before the review counts as open again. */
const INCORPORATE_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const CARD_FACTS_TTL_MS = 30_000;

/**
 * The one path both the agent and the Control UI use. Every operation ends in the same
 * record shape, which is what makes an agent remark editable with the human tools.
 */
export class DocReviewService {
  private readonly store: DocReviewStore;
  private readonly reviewPath: string;
  private readonly roots: string[];
  private readonly defaultAuthor: string;
  private readonly preAnnotationRequired: boolean;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private pdfLayerWarned = false;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private readonly preAnnotator: PreAnnotator;
  private readonly autoArchiveMs: number;
  protected readonly feedbackGraceMs: number;
  private readonly cards?: CardFactsPort;
  private cardCache?: { at: number; key: string; facts: Map<string, CardFacts> };
  private readonly basePath: string;
  private readonly feedbackPorts: FeedbackPorts;
  private readonly outbox: FeedbackOutbox;
  private readonly titles = new Map<string, string>();
  private readonly heads = new Map<string, string | undefined>();
  private archiveTimer?: ReturnType<typeof setInterval>;

  constructor(options: DocReviewServiceOptions & { now?: () => Date }) {
    this.store = new DocReviewStore(options.dataDir);
    const base = options.controlUiBasePath?.trim().replace(/^\/+|\/+$/gu, "");
    this.basePath = base ? "/" + base : "";
    this.reviewPath = `${this.basePath}/openreview`;
    this.roots = options.fileRoots ?? [];
    this.defaultAuthor = options.defaultAuthor ?? DEFAULT_AUTHOR;
    this.preAnnotationRequired = options.preAnnotationRequired ?? true;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => {});
    this.autoArchiveMs = (options.autoArchiveHours ?? DEFAULT_AUTO_ARCHIVE_HOURS) * 3_600_000;
    this.feedbackGraceMs = (options.feedbackGraceSeconds ?? DEFAULT_FEEDBACK_GRACE_SECONDS) * 1000;
    if (options.cards) {
      this.cards = options.cards;
    }
    this.feedbackPorts = options.feedback ?? {};
    this.outbox = new FeedbackOutbox({ root: options.dataDir, now: this.now, log: this.log });
    this.outbox.setSender((record, save) => this.sendFeedback(record, save));
    // The pre-review records suggestions through the agent tool itself: one annotation path.
    const annotateTool = createDocReviewTools(() => this).find(
      (tool) => tool.name === "docreview_annotate",
    );
    if (!annotateTool) {
      throw new Error("docreview_annotate is not registered");
    }
    const annotate = annotateTool.execute as (id: string, params: unknown) => Promise<unknown>;
    this.preAnnotator = new PreAnnotator({
      config: options.preAnnotation ?? { ...DEFAULT_PRE_ANNOTATION },
      complete: options.complete,
      ...(options.background ? { background: options.background } : {}),
      now: this.now,
      log: this.log,
      port: {
        source: (documentId) => this.preAnnotationSource(documentId),
        annotations: (documentId) => this.listAnnotations(documentId),
        annotate: (params) => annotate("preannotation", params),
        readState: async (documentId) => {
          const document = await this.store.getDocument(documentId);
          return this.store.readPreAnnotation<PreAnnotationState>(document.id);
        },
        writeState: async (state) => {
          const document = await this.store.getDocument(state.documentId);
          await this.store.writePreAnnotation(document.id, state);
        },
      },
    });
  }

  /** Starts the automatic pre-review in the background; an ingest never waits for or fails on it. */
  private afterIngest(documentId: string, trigger: "ingest" | "revision"): void {
    void this.preAnnotator.afterIngest(documentId, trigger).catch((error: unknown) => {
      this.log(`pre-review for ${documentId} did not start: ${docReviewErrorMessage(error)}`);
    });
  }

  /** The text a pre-review reads: the current revision, the same bytes an anchor is checked against. */
  private async preAnnotationSource(documentId: string): Promise<PreAnnotationSource> {
    const document = await this.store.getDocument(documentId);
    const revision = await this.currentRevision(document);
    const base = {
      documentId: document.id,
      name: document.name,
      format: document.format,
      revisionId: revision.id,
      sha256: revision.sha256,
    };
    if (TEXT_FORMATS.has(document.format)) {
      const payload = await this.store.readRevisionPayload(document.id, revision);
      return { ...base, text: decodeText(payload) };
    }
    if (document.format === "docx") {
      const payload = await this.store.readRevisionPayload(document.id, revision);
      return { ...base, text: (await extractDocxText(payload)).text, part: DOCX_DOCUMENT_PART };
    }
    return {
      ...base,
      unsupported:
        "PDF: suggestions need page rectangles, which a text-only pass cannot place safely. Add remarks by hand.",
    };
  }

  /** Resolves when every automatic pre-review started so far has settled. */
  async settlePreAnnotation(): Promise<void> {
    await this.preAnnotator.idle();
  }

  async preAnnotationStatus(documentId: string): Promise<PreAnnotationState> {
    const document = await this.store.getDocument(documentId);
    return this.preAnnotator.status(document.id);
  }

  /** "Generate suggestions": runs now, for new and existing documents alike. */
  async requestPreAnnotation(documentId: string): Promise<PreAnnotationState> {
    const document = await this.store.getDocument(documentId);
    return this.preAnnotator.request(document.id);
  }

  async init(): Promise<void> {
    await this.store.init();
  }

  /** Serializes writes so two annotations cannot lose each other in a snapshot rewrite. */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(work, work);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  private timestamp(at?: string): string {
    return at ? new Date(Date.parse(at)).toISOString() : this.now().toISOString();
  }

  /**
   * Every document with its derived review state. A document whose files cannot be read
   * stays in the list (state from what is readable) instead of breaking the whole list.
   */
  async listDocuments(): Promise<DocumentListRow[]> {
    const documents = await this.store.listDocuments();
    const cards = await this.cardFactsFor(documents);
    const feedback = new Map<string, FeedbackRecord[]>();
    for (const record of await this.outbox.all()) {
      feedback.set(record.documentId, [...(feedback.get(record.documentId) ?? []), record]);
    }
    // One unreadable document never takes the whole list down: it stays listed as new.
    const rows = await Promise.all(
      documents.map((document) =>
        this.listRow(document, cards, feedback).catch((error: unknown) => {
          this.log(`list row ${document.id}: ${docReviewErrorMessage(error)}`);
          return this.fallbackRow(document);
        }),
      ),
    );
    return this.groupFormats(documents, rows);
  }

  private async listRow(
    document: DocumentRecord,
    cards: Map<string, CardFacts>,
    feedback: Map<string, FeedbackRecord[]>,
  ): Promise<DocumentListRow> {
    const stored = await this.store.readSnapshot(document.id, this.timestamp());
    const live = liveAnnotations(stored.annotations);
    const origin = reviewOrigin(document);
    return {
      id: document.id,
      name: document.name,
      format: document.format,
      createdAt: document.createdAt,
      revisionId: document.currentRevisionId,
      annotations: live.length,
      openAnnotations: live.filter(isOpen).length,
      verdicts: stored.verdicts.length,
      review: await this.statusFrom(document, stored, cards),
      origin: {
        agentId: origin.agentId,
        ...(origin.cardId ? { cardId: origin.cardId } : {}),
        fallback: origin.fallback,
      },
      title: await this.titleOf(document, origin.cardId ? cards.get(origin.cardId) : undefined),
      context: this.contextOf(document, origin.cardId ? cards.get(origin.cardId) : undefined),
      ...this.withFeedback(feedback.get(document.id)),
      ...(await this.mailOf(document).then((mail) => (mail ? { mail } : {}))),
    };
  }

  private fallbackRow(document: DocumentRecord): DocumentListRow {
    const origin = reviewOrigin(document);
    return {
      id: document.id,
      name: document.name,
      format: document.format,
      createdAt: document.createdAt,
      revisionId: document.currentRevisionId,
      annotations: 0,
      openAnnotations: 0,
      verdicts: 0,
      review: {
        state: "new",
        group: "waiting",
        since: document.createdAt,
        revisionId: document.currentRevisionId,
        openAnnotations: 0,
      },
      origin: {
        agentId: origin.agentId,
        ...(origin.cardId ? { cardId: origin.cardId } : {}),
        fallback: origin.fallback,
      },
      title: cleanFileName(document.name),
      context: { agentId: origin.agentId, fallback: origin.fallback },
    };
  }

  /** Rows of one document in several formats: the editable one stands for the group. */
  private groupFormats(documents: DocumentRecord[], rows: DocumentListRow[]): DocumentListRow[] {
    const rank: Record<string, number> = { docx: 0, markdown: 1, text: 2, latex: 3, pdf: 4 };
    const groups = new Map<string, DocumentListRow[]>();
    documents.forEach((document, index) => {
      const key = this.siblingKey(document);
      groups.set(key, [...(groups.get(key) ?? []), rows[index]!]);
    });
    for (const members of groups.values()) {
      if (new Set(members.map((row) => row.format)).size < 2) {
        continue;
      }
      const ordered = members.toSorted(
        (a, b) =>
          (rank[a.format] ?? 9) - (rank[b.format] ?? 9) || a.createdAt.localeCompare(b.createdAt),
      );
      const formats = ordered.map((row) => ({ id: row.id, format: row.format }));
      const primary = ordered[0]!;
      for (const row of ordered) {
        row.formats = formats;
        if (row !== primary) {
          row.siblingOf = primary.id;
        }
      }
    }
    return rows;
  }

  private withFeedback(records: FeedbackRecord[] | undefined): { feedback?: FeedbackSummary } {
    const summary = records ? summarizeFeedback(records) : undefined;
    return summary ? { feedback: summary } : {};
  }

  private async titleOf(document: DocumentRecord, card: CardFacts | undefined): Promise<string> {
    const key = `${document.id}:${document.currentRevisionId}:${card?.title ?? ""}`;
    const cached = this.titles.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const head = await this.headOf(document);
    const title = displayTitle({
      name: document.name,
      format: document.format,
      head,
      cardTitle: card?.title,
    });
    this.titles.set(key, title);
    return title;
  }

  /** The first 8 KB of the current text (text formats), cached per revision. */
  private async headOf(document: DocumentRecord): Promise<string | undefined> {
    if (!TEXT_FORMATS.has(document.format)) {
      return undefined;
    }
    const key = `${document.id}:${document.currentRevisionId}`;
    if (this.heads.has(key)) {
      return this.heads.get(key);
    }
    const revision = await this.store.readRevision(document.id, document.currentRevisionId);
    const bytes = revision
      ? await this.store.readRevisionPayload(document.id, revision).catch(() => undefined)
      : undefined;
    // A prefix can end inside a character: decode leniently, the head is only for titles.
    const head = bytes ? new TextDecoder("utf-8").decode(bytes.slice(0, 8192)) : undefined;
    this.heads.set(key, head);
    return head;
  }

  /** A mail draft (recipients and subject at the top) gets "Freigeben und senden". */
  private async mailOf(document: DocumentRecord): Promise<MailDraft | undefined> {
    return mailDraftOf(await this.headOf(document));
  }

  private contextOf(document: DocumentRecord, card: CardFacts | undefined): ReviewContext {
    const origin = reviewOrigin(document);
    return {
      agentId: origin.agentId,
      fallback: origin.fallback,
      ...(origin.cardId
        ? {
            cardId: origin.cardId,
            cardLink: `${this.basePath}/workboard?p.cardId=${encodeURIComponent(origin.cardId)}`,
          }
        : {}),
      ...(card?.title ? { cardTitle: card.title } : {}),
      ...(card?.ask ? { ask: card.ask } : {}),
      ...(origin.sessionKey
        ? {
            sessionKey: origin.sessionKey,
            chatLink: `${this.basePath}/chat?session=${encodeURIComponent(origin.sessionKey)}`,
          }
        : {}),
    };
  }

  /** Workboard facts for the cards of these documents, cached briefly; never throws. */
  private async cardFactsFor(
    documents: readonly DocumentRecord[],
  ): Promise<Map<string, CardFacts>> {
    if (!this.cards) {
      return new Map();
    }
    const ids = [
      ...new Set(
        documents
          .map((document) => reviewOrigin(document).cardId)
          .filter((id): id is string => Boolean(id)),
      ),
    ].toSorted();
    if (ids.length === 0) {
      return new Map();
    }
    const key = ids.join(",");
    const cached = this.cardCache;
    if (cached && cached.key === key && Date.now() - cached.at < CARD_FACTS_TTL_MS) {
      return cached.facts;
    }
    try {
      // The Workboard answers at most 200 cards per call.
      const facts = new Map<string, CardFacts>();
      for (let start = 0; start < ids.length; start += 200) {
        for (const [id, fact] of await this.cards(ids.slice(start, start + 200))) {
          facts.set(id, fact);
        }
      }
      this.cardCache = { at: Date.now(), key, facts };
      return facts;
    } catch (error) {
      this.log(`Workboard card facts unavailable: ${docReviewErrorMessage(error)}`);
      return new Map();
    }
  }

  private revisionFacts(
    revision: RevisionRecord | undefined,
    document: DocumentRecord,
  ): RevisionFacts {
    if (!revision) {
      return {
        id: document.currentRevisionId,
        kind: "original",
        createdAt: document.createdAt,
        byReviewer: false,
        applied: 0,
        skipped: 0,
      };
    }
    const byReviewer =
      revision.via === "write-back" ||
      (revision.via === undefined &&
        revision.kind === "revision" &&
        revision.author !== "ingest" &&
        revision.author === this.defaultAuthor);
    return {
      id: revision.id,
      kind: revision.kind,
      createdAt: revision.createdAt,
      byReviewer,
      applied: revision.appliedAnnotationIds.length,
      skipped: revision.skipped.filter((entry) => !entry.noChange).length,
      ...(revision.notAccepted ? { notAccepted: revision.notAccepted } : {}),
    };
  }

  private async statusFrom(
    document: DocumentRecord,
    stored: { annotations: Annotation[]; verdicts: Verdict[]; lifecycle?: LifecycleEntry[] },
    cards?: Map<string, CardFacts>,
  ): Promise<DocumentStatus> {
    const revision = await this.store.readRevision(document.id, document.currentRevisionId);
    const cardId = reviewOrigin(document).cardId;
    return deriveStatus({
      documentCreatedAt: document.createdAt,
      documentName: document.name,
      current: this.revisionFacts(revision, document),
      annotations: stored.annotations,
      verdicts: stored.verdicts,
      lifecycle: stored.lifecycle ?? [],
      technical: isTechnicalAttachment(document, cardId ? cards?.get(cardId) : undefined) === true,
      now: this.now(),
      autoArchiveMs: this.autoArchiveMs,
      incorporateTimeoutMs: INCORPORATE_TIMEOUT_MS,
    });
  }

  /** The derived review state of one document (see domain/status.ts). */
  async reviewStatus(documentId: string): Promise<DocumentStatus> {
    const document = await this.store.getDocument(documentId);
    const stored = await this.store.readSnapshot(document.id, this.timestamp());
    return this.statusFrom(document, stored, await this.cardFactsFor([document]));
  }

  async ingestFromPath(input: {
    origin?: IngestOrigin;
    path: string;
    kind?: DocumentSourceKind;
    reference?: string;
    declaredMime?: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord }> {
    const resolved = await resolveWithinRoots(this.roots, input.path);
    const { readFile } = await import("node:fs/promises");
    const bytes = new Uint8Array(await readFile(resolved));
    return this.ingestBytes({
      origin: input.origin,
      name: resolved.split("/").pop() ?? "document",
      bytes,
      ...(input.declaredMime === undefined ? {} : { declaredMime: input.declaredMime }),
      kind: input.kind ?? "path",
      reference: input.reference ?? resolved,
    });
  }

  async ingestBytes(input: {
    origin?: IngestOrigin;
    name: string;
    bytes: Uint8Array;
    declaredMime?: string;
    kind?: DocumentSourceKind;
    reference?: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord }> {
    const name = asNonEmptyString(input.name);
    if (!name) {
      throw new DocReviewError("invalid-input", "an ingested document needs a file name");
    }
    const format = sniffFormat({
      name,
      ...(input.declaredMime === undefined ? {} : { declaredMime: input.declaredMime }),
      bytes: input.bytes,
    });
    const at = this.timestamp();
    const created = await this.store.createDocument({
      name,
      format,
      bytes: input.bytes,
      at,
      source: {
        ...input.origin,
        kind: input.kind ?? "upload",
        reference: input.reference ?? name,
        sha256: sha256Hex(input.bytes),
        at,
      },
    });
    this.afterIngest(created.document.id, "ingest");
    return created;
  }

  /** The one deep link the review surfaces share; callers must not rebuild it. */
  reviewLink(documentId: string): string {
    return `${this.reviewPath}?p.documentId=${encodeURIComponent(documentId)}`;
  }

  /**
   * The idempotent ingest both the bytes and the path route use: the reference names
   * the document, so a repeat of the same content returns the existing document and a
   * repeat of the same reference with new content appends a revision instead of
   * creating a second document. Callers with no stable name for the file (the
   * interactive paths) keep the plain `ingestBytes`, which always creates.
   */
  private async ingestIdempotent(input: {
    origin?: IngestOrigin;
    name: string;
    bytes: Uint8Array;
    format: DocumentFormat;
    kind: DocumentSourceKind;
    reference: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord; link: string }> {
    const sha256 = sha256Hex(input.bytes);
    const at = this.timestamp();
    let trigger: "ingest" | "revision" | undefined;
    const result = await this.serialize(async () => {
      let existing = await this.store.findDocumentByReference(input.reference);
      if (!existing) {
        // The same source again after its review was archived: bring the document back,
        // so a new version shows up as "Überarbeitet" with its history, not as a stranger.
        const archived = await findArchivedRecord(this.store.root, (record) =>
          record.sources.some((source) => source.reference === input.reference),
        );
        const unchanged =
          archived &&
          (archived.sources.at(-1)?.sha256 === sha256 ||
            (await this.revisionAnywhere(archived.id, archived.currentRevisionId))?.sha256 ===
              sha256);
        if (archived && unchanged) {
          // The same content again: it stays archived, the caller gets its record and link.
          const revision = await this.revisionAnywhere(archived.id, archived.currentRevisionId);
          if (revision) {
            return { document: archived, revision, link: this.reviewLink(archived.id) };
          }
        }
        if (archived) {
          await withHygieneLock(
            this.store.root,
            () => restoreDocument(this.store.root, archived.id, this.now()),
            { log: this.log },
          );
          existing = await this.store.getDocument(archived.id);
        }
      }
      const revised = existing ? undefined : await this.findByRevisedContent(sha256, input.origin);
      if (revised) {
        // The file is a revision OpenReview produced (for example the copy attached to the
        // card with the feedback): it stays that document instead of a second review entry.
        // The routing of the original source is kept; only the reference is recorded.
        const document = await this.store.appendDocumentSource(revised.document.id, {
          kind: input.kind,
          reference: input.reference,
          sha256,
          at,
          ...(input.origin?.cardId ? { cardId: input.origin.cardId } : {}),
        });
        return { document, revision: revised.revision, link: this.reviewLink(document.id) };
      }
      if (!existing) {
        trigger = "ingest";
        const { document, revision } = await this.store.createDocument({
          name: input.name,
          format: input.format,
          bytes: input.bytes,
          at,
          source: { ...input.origin, kind: input.kind, reference: input.reference, sha256, at },
        });
        return { document, revision, link: this.reviewLink(document.id) };
      }
      const current = await this.currentRevision(existing);
      // A retry of the latest attachment must not roll back a reviewed draft.
      if (current.sha256 === sha256 || existing.sources.at(-1)?.sha256 === sha256) {
        return { document: existing, revision: current, link: this.reviewLink(existing.id) };
      }
      const base = current;
      const revision: RevisionRecord = {
        id: `rev_${sha256.slice(0, 12)}_${newId("r").slice(2, 10)}`,
        documentId: existing.id,
        kind: "revision",
        createdAt: at,
        author: "ingest",
        baseSha256: base.sha256,
        sha256,
        format: input.format,
        payloadName: input.name,
        appliedAnnotationIds: [],
        skipped: [],
        via: "ingest",
      };
      await this.store.saveRevision(existing.id, revision, input.bytes);
      await this.store.setCurrentRevision(existing.id, revision.id);
      const document = await this.store.appendDocumentSource(existing.id, {
        ...input.origin,
        kind: input.kind,
        reference: input.reference,
        sha256,
        at,
      });
      await this.store.appendEvent(existing.id, {
        type: "document.reingested",
        at,
        name: input.name,
        sha256,
        reference: input.reference,
      });
      trigger = "revision";
      return { document, revision, link: this.reviewLink(existing.id) };
    });
    if (trigger) {
      this.afterIngest(result.document.id, trigger);
    }
    return result;
  }

  /** A document whose current revision (not its original) has exactly these bytes. */
  private async findByRevisedContent(
    sha256: string,
    origin: IngestOrigin | undefined,
  ): Promise<{ document: DocumentRecord; revision: RevisionRecord } | undefined> {
    for (const document of await this.store.listDocuments()) {
      // Only the document's own card or creator may hand its revision back; an unrelated
      // upload of the same bytes stays a document of its own (never re-routes feedback).
      const owner = reviewOrigin(document);
      const sameCard = Boolean(origin?.cardId) && origin?.cardId === owner.cardId;
      const sameCreator =
        !origin?.cardId &&
        Boolean(origin?.agentId) &&
        !owner.fallback &&
        origin?.agentId === owner.agentId;
      if (!sameCard && !sameCreator) {
        continue;
      }
      const revision = await this.store
        .readRevision(document.id, document.currentRevisionId)
        .catch(() => undefined);
      if (revision?.kind === "revision" && revision.sha256 === sha256) {
        return { document, revision };
      }
    }
    return undefined;
  }

  /**
   * Content-addressed ingest for callers that hand over bytes (chat attachments, card
   * attachments). `reference` (or `idempotencyKey` when no explicit reference is named)
   * is the ingest key: the same key plus the same bytes return the same document and
   * revision, no matter how often the caller retries.
   */
  async ingestBytesIdempotent(input: {
    origin?: IngestOrigin;
    name: string;
    bytes: Uint8Array;
    declaredMime?: string;
    reference?: string;
    idempotencyKey?: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord; link: string }> {
    const name = asNonEmptyString(input.name);
    if (!name) {
      throw new DocReviewError("invalid-input", "an ingested document needs a file name");
    }
    // The format check runs before any write, so an unsupported file is refused by
    // name even when it is re-ingested under a known reference.
    const format = sniffFormat({
      name,
      ...(input.declaredMime === undefined ? {} : { declaredMime: input.declaredMime }),
      bytes: input.bytes,
    });
    const reference =
      asNonEmptyString(input.reference) ?? asNonEmptyString(input.idempotencyKey) ?? name;
    return this.ingestIdempotent({
      origin: input.origin,
      name,
      bytes: input.bytes,
      format,
      kind: "attachment",
      reference,
    });
  }

  /** Path route for idempotent consumers (the Workboard backfill); see `ingestIdempotent`. */
  async ingestFromPathIdempotent(input: {
    origin?: IngestOrigin;
    path: string;
    reference?: string;
    idempotencyKey?: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord; link: string }> {
    const resolved = await resolveWithinRoots(this.roots, input.path);
    const { readFile } = await import("node:fs/promises");
    const bytes = new Uint8Array(await readFile(resolved));
    const name = resolved.split("/").pop() ?? "document";
    const format = sniffFormat({ name, bytes });
    const reference =
      asNonEmptyString(input.reference) ?? asNonEmptyString(input.idempotencyKey) ?? resolved;
    return this.ingestIdempotent({
      origin: input.origin,
      name,
      bytes,
      format,
      kind: "path",
      reference,
    });
  }

  async readDocument(
    documentId: string,
    preview = false,
  ): Promise<{
    document: DocumentRecord;
    origin: ReturnType<typeof reviewOrigin>;
    currentRevision: RevisionRecord;
    reviewToken: string;
    remarks: Annotation[];
    sha256: string;
    text?: string;
    bytes: number;
    preview?: PreviewNode[];
    /** PDF only: the pages the rendered view lays out. */
    pages?: PdfPageSize[];
    /** PDF only: why its pages and text can't be shown; the review stays available. */
    previewError?: string;
    /** Derived review state, title, origin context and delivery line; not in the reviewToken. */
    status: DocumentStatus;
    title: string;
    context: ReviewContext;
    feedback?: FeedbackSummary;
    mail?: MailDraft;
  }> {
    const document = await this.store.getDocument(documentId);
    const currentRevision = await this.currentRevision(document);
    const pdf = document.format === "pdf";
    const bytes = pdf
      ? await this.store.readOriginalBytes(document, document.originSha256)
      : await this.store.readRevisionPayload(document.id, currentRevision);
    const sha256 = sha256Hex(bytes);
    if (sha256 !== (pdf ? document.originSha256 : currentRevision.sha256)) {
      throw new DocReviewError(
        "invalid-input",
        "Review payload no longer matches its recorded hash",
      );
    }
    const remarks = (await this.listAnnotations(document.id)).filter(contributesToRevision);
    const origin = reviewOrigin(document);
    const reviewToken = sha256Hex(
      JSON.stringify([document.id, currentRevision.id, sha256, origin, remarks]),
    );
    const read = {
      document,
      origin,
      currentRevision,
      remarks,
      reviewToken,
      sha256,
      bytes: bytes.byteLength,
      ...(await this.presentation(document)),
    };
    if (document.format === "pdf") {
      try {
        const { text, pages } = await readPdf(bytes, document.originSha256);
        return { ...read, text, pages };
      } catch (error) {
        return { ...read, previewError: docReviewErrorMessage(error) };
      }
    }
    if (document.format === "docx") {
      if (!preview) {
        return { ...read, text: (await extractDocxText(bytes)).text };
      }
      const zip = await loadZip(bytes);
      const xml = await zip.file(DOCX_DOCUMENT_PART)!.async("string");
      const { text } = extractFromXml(xml);
      try {
        const { docxPreview } = await import("./formats/docx-preview.js");
        return { ...read, text, preview: await docxPreview(zip, xml, text) };
      } catch {
        return { ...read, text, previewError: "Word preview unavailable. Showing extracted text." };
      }
    }
    const text = decodeText(bytes);
    if (preview && document.format === "markdown") {
      try {
        const { markdownPreview } = await import("./formats/markdown-preview.js");
        return { ...read, text, preview: markdownPreview(text) };
      } catch {
        return { ...read, text, previewError: "Markdown preview unavailable. Showing source." };
      }
    }
    return { ...read, text };
  }

  async revise(input: AgentRevision, actor: string | undefined): Promise<RevisionRecord> {
    const revision = await this.serializeRevise(input, actor);
    this.afterIngest(revision.documentId, "revision");
    void this.outbox.tick();
    return revision;
  }

  private async serializeRevise(
    input: AgentRevision,
    actor: string | undefined,
  ): Promise<RevisionRecord> {
    return this.serialize(async () => {
      const {
        document,
        currentRevision: base,
        text,
        reviewToken,
        remarks,
        origin,
      } = await this.readDocument(input.documentId);
      if (!TEXT_FORMATS.has(document.format) || text === undefined) {
        throw new DocReviewError(
          "unsupported-format",
          "Use mechanical write-back for PDF and DOCX",
        );
      }
      if (!actor || actor !== origin.agentId) {
        throw new DocReviewError(
          "invalid-input",
          "Only the named review agent can revise this document",
        );
      }
      if (base.id !== input.revisionId || reviewToken !== input.reviewToken) {
        throw new DocReviewError(
          "invalid-input",
          "Review changed; read the current revision and remarks again",
        );
      }
      const { applied, skipped } = validateOutcomes(input, remarks, text);
      const bytes = new TextEncoder().encode(input.text);
      const sha256 = sha256Hex(bytes);
      const at = this.timestamp();
      const snapshot = await this.store.readSnapshot(document.id, at);
      // "Einarbeiten und abnehmen": accepted on its own once every remark was applied or
      // asked for no change. A request that was reopened, decided or expired does not count.
      const lifecycle = snapshot.lifecycle ?? [];
      // An interrupted dispatch may leave a reservation behind. Only the turn
      // issued for that reservation can auto-accept; legacy pairs lack both IDs.
      const reservation = latestIncorporation(lifecycle, base.id);
      const asked = reservation?.requestId === input.requestId ? reservation : undefined;
      const blocking = skipped.filter((entry) => !entry.noChange);
      let notAccepted: NotAcceptedReason | undefined;
      if (reservation?.accept && !asked) {
        notAccepted = { reason: "requestMismatch" };
      } else if (asked?.accept) {
        if (lifecycle.some((entry) => entry.type === "reopened" && entry.at > asked.at)) {
          notAccepted = { reason: "reopened" };
        } else if (snapshot.verdicts.some((verdict) => verdict.decidedAt > asked.at)) {
          notAccepted = { reason: "decided" };
        } else if (Date.parse(at) - Date.parse(asked.at) > INCORPORATE_TIMEOUT_MS) {
          notAccepted = { reason: "expired" };
        } else if (blocking[0]) {
          notAccepted = { reason: "skipped", count: blocking.length, first: blocking[0].reason };
        }
      }
      const revision: RevisionRecord = {
        id: `rev_${sha256.slice(0, 12)}_${newId("r").slice(2, 10)}`,
        documentId: document.id,
        kind: "revision",
        createdAt: at,
        author: actor,
        baseSha256: base.sha256,
        sha256,
        format: document.format,
        payloadName: document.name,
        appliedAnnotationIds: applied,
        skipped,
        ...(notAccepted ? { notAccepted } : {}),
        diff: unifiedDiff(text, input.text, { fromFile: base.id, toFile: document.name }),
        via: "agent",
      };
      const done = new Set(applied);
      const unchanged = new Map(
        skipped
          .filter((entry) => entry.noChange)
          .map((entry) => [entry.annotationId, entry.reason]),
      );
      const annotations = snapshot.annotations.map((annotation) => {
        const reason = unchanged.get(annotation.id);
        return done.has(annotation.id) || reason !== undefined
          ? setResolution(annotation, {
              resolution: "done",
              origin: "agent",
              by: revision.author,
              at,
              note: reason ?? revision.id,
              ...(reason === undefined ? {} : { noChange: true }),
            })
          : annotation;
      });
      await this.store.saveRevision(document.id, revision, bytes);
      await this.store.setCurrentRevision(document.id, revision.id);
      try {
        await this.store.writeSnapshot(document.id, { ...snapshot, annotations, updatedAt: at });
      } catch (error) {
        await this.store.setCurrentRevision(document.id, base.id);
        throw error;
      }
      await this.store.appendEvent(document.id, {
        type: "revision.created",
        at,
        revisionId: revision.id,
        baseRevisionId: base.id,
        sha256,
        applied: applied.length,
        skipped: skipped.length,
      });
      if (asked?.accept && !notAccepted) {
        await this.acceptLocked(document.id, { by: asked.by, auto: true });
      }
      return revision;
    });
  }

  /** One page of a stored PDF original as a PNG for the rendered view. */
  async renderPage(input: { documentId: string; page: number; width?: number }): Promise<{
    page: number;
    mimeType: "image/png";
    spans: PdfSpan[];
    data: string;
  }> {
    if (!Number.isInteger(input.page) || input.page < 1) {
      throw new DocReviewError("invalid-input", "page must be a whole number from 1");
    }
    const document = await this.store.getDocument(input.documentId);
    if (document.format !== "pdf") {
      throw new DocReviewError("unsupported-format", "only PDF documents have page images");
    }
    const bytes = await this.store.readOriginalBytes(document, document.originSha256);
    const png = await renderPdfPage(
      bytes,
      input.page,
      Number.isFinite(input.width) ? input.width : undefined,
    );
    const spans = await readPdf(bytes, document.originSha256)
      .then((content) => pdfLayer(bytes, input.page, content))
      .catch((error: unknown) => {
        // The page stays usable without a text layer, but a broken layer must be visible.
        if (!this.pdfLayerWarned) {
          this.pdfLayerWarned = true;
          this.log(`PDF text layer unavailable: ${docReviewErrorMessage(error)}`);
        }
        return [] as PdfSpan[];
      });
    return {
      page: input.page,
      spans,
      mimeType: "image/png",
      data: Buffer.from(png).toString("base64"),
    };
  }

  async listAnnotations(documentId: string): Promise<Annotation[]> {
    // Index check first: a read must name a document the store actually holds, exactly
    // like the write paths, so a crafted id cannot reach a snapshot outside the root.
    const document = await this.store.getDocument(documentId);
    const snapshot = await this.store.readSnapshot(document.id, this.timestamp());
    return liveAnnotations(snapshot.annotations);
  }

  private anchorFrom(request: CreateAnnotationRequest, sha256: string): AnnotationAnchor {
    if (request.general === true) {
      return { kind: "document" };
    }
    if (request.page !== undefined || request.rect !== undefined) {
      if (request.page === undefined || request.rect === undefined) {
        throw new DocReviewError(
          "invalid-input",
          "a page annotation needs both a page and a rectangle",
        );
      }
      return request.quadPoints === undefined
        ? { kind: "pdf-rect", page: request.page, rect: request.rect }
        : {
            kind: "pdf-rect",
            page: request.page,
            rect: request.rect,
            quadPoints: request.quadPoints,
          };
    }
    // A Word selection names its occurrence by offset; the quote alone would be ambiguous.
    if (request.part !== undefined && request.start !== undefined && request.end !== undefined) {
      return {
        kind: "office-range",
        part: request.part,
        start: request.start,
        end: request.end,
        fileSha256: sha256,
        ...(request.quote === undefined ? {} : { quote: request.quote }),
      };
    }
    if (request.quote !== undefined) {
      return request.range === undefined
        ? { kind: "text-quote", quote: request.quote, fileSha256: sha256 }
        : { kind: "text-quote", quote: request.quote, fileSha256: sha256, range: request.range };
    }
    throw new DocReviewError(
      "invalid-input",
      "an annotation needs an anchor: a quote, a page with a rectangle, or an office range",
    );
  }

  async createAnnotation(request: CreateAnnotationRequest): Promise<Annotation> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(request.documentId);
      const annotation = await this.buildAnnotation(document, request);
      if (isEmptySpan(annotation.anchor)) {
        throw new DocReviewError("invalid-input", "select some text before marking it");
      }
      // A repeated click or a replayed request must not stack an identical mark.
      const { annotations } = await this.store.readSnapshot(document.id, this.timestamp());
      const existing = findCongruent(annotations, annotation);
      if (existing) {
        return existing;
      }
      await this.store.saveAnnotation(document.id, annotation);
      return annotation;
    });
  }

  /**
   * Speech writes only append, inside the write queue, so a spoken segment can never
   * overwrite an edit and a retried segment is recorded once. The remark must belong to
   * the named document: a late result never lands in another review.
   */
  async dictate(request: DictationRequest): Promise<Annotation | DictationIgnored> {
    if (request.text.trim().length === 0) {
      throw new DocReviewError("invalid-input", "a spoken segment needs its spoken text");
    }
    const text = stripTimestampMarkers(request.text);
    const segmentId = asNonEmptyString(request.segmentId);
    if (!segmentId) {
      throw new DocReviewError("invalid-input", "a spoken segment needs its segment id");
    }
    const segment = {
      id: segmentId,
      ...(request.capturedAt === undefined ? {} : { capturedAt: request.capturedAt }),
    };
    return this.serialize(async () => {
      const document = await this.store.getDocument(request.documentId);
      const { annotations } = await this.store.readSnapshot(document.id, this.timestamp());
      const replayed = annotations.find((annotation) =>
        annotation.history.some((entry) => entry.segment?.id === segmentId),
      );
      if (replayed) {
        return replayed;
      }
      if (request.annotationId === undefined) {
        if (isSpeechDebris(text)) {
          return { ignored: true };
        }
        const created = await this.buildAnnotation(document, {
          ...request,
          tool: request.general === true ? "note" : "comment",
          body: text,
          origin: "human",
        });
        const [first, ...rest] = created.history;
        const annotation = { ...created, history: first ? [{ ...first, segment }, ...rest] : [] };
        await this.store.saveAnnotation(document.id, annotation);
        return annotation;
      }
      const target = annotations.find(
        (annotation) => annotation.id === request.annotationId && !isDeleted(annotation),
      );
      if (!target) {
        throw new DocReviewError(
          "not-found",
          `the remark ${request.annotationId} for this speech is not in this review`,
        );
      }
      if (text.length === 0 || (target.body.trim().length === 0 && isSpeechDebris(text))) {
        return { ignored: true };
      }
      const next = dictateIntoAnnotation(target, {
        text,
        by: request.author ?? this.defaultAuthor,
        origin: "human",
        at: this.timestamp(),
        segment,
      });
      await this.store.saveAnnotation(document.id, next);
      return next;
    });
  }

  /** Builds a validated annotation; the caller saves it inside the write queue. */
  private async buildAnnotation(
    document: DocumentRecord,
    request: CreateAnnotationRequest,
  ): Promise<Annotation> {
    const revision = await this.currentRevision(document);
    const payload = await this.store.readRevisionPayload(document.id, revision);
    const sha256 = sha256Hex(payload);
    // Write-back places a Word range by these offsets, so they must hold the quoted text.
    if (
      document.format === "docx" &&
      request.part === DOCX_DOCUMENT_PART &&
      request.start !== undefined &&
      request.end !== undefined &&
      request.quote !== undefined &&
      (await extractDocxText(payload)).text.slice(request.start, request.end) !== request.quote
    ) {
      throw new DocReviewError(
        "anchor-missing",
        "the selected passage is not at that place in the current Word text; reload the review and select it again",
      );
    }
    const at = this.timestamp(request.at);
    await this.store.setSessionStartedAt(document.id, at);
    const snapshot = await this.store.readSnapshot(document.id, at);
    const offsetMs = snapshot.sessionStartedAt
      ? offsetMsAt(
          {
            id: "session",
            documentId: document.id,
            revisionId: revision.id,
            startedAt: snapshot.sessionStartedAt,
            startedAtMs: Date.parse(snapshot.sessionStartedAt),
          },
          at,
        )
      : 0;
    return createAnnotation({
      documentId: document.id,
      revisionId: revision.id,
      tool: request.tool as AnnotationTool,
      anchor: this.anchorFrom(request, sha256),
      body: request.body ?? "",
      author: request.author ?? this.defaultAuthor,
      origin: request.origin ?? "human",
      via: request.via ?? (request.origin === "agent" ? "agent" : "ui"),
      offsetMs,
      createdAt: at,
      ...(request.color === undefined ? {} : { color: request.color }),
      ...(request.stamp === undefined ? {} : { stamp: request.stamp }),
      ...(request.severity === undefined
        ? {}
        : { severity: request.severity as AnnotationSeverity }),
      ...(request.agentRunId === undefined ? {} : { agentRunId: request.agentRunId }),
      ...(request.proposal === undefined ? {} : { proposal: request.proposal }),
    });
  }

  async triage(input: TriageRequest): Promise<Annotation> {
    return this.serialize(async () => {
      const { document, annotation } = await this.findLiveAnnotation(input.annotationId);
      const by = input.by ?? (input.origin === "agent" ? "agent" : this.defaultAuthor);
      let body = input.body;
      if (
        body !== undefined &&
        input.baseBody !== undefined &&
        input.baseBody !== annotation.body
      ) {
        if (!annotation.body.startsWith(input.baseBody)) {
          throw new DocReviewError(
            "invalid-input",
            "this remark changed while it was being edited; reload it and edit again",
          );
        }
        const spoken = annotation.body.slice(input.baseBody.length).trim();
        body = spoken ? `${body.trimEnd()} ${spoken}` : body;
      }
      const next =
        input.state === "edited" && body !== undefined
          ? editAnnotation(annotation, {
              body,
              by,
              origin: input.origin ?? "human",
              at: this.timestamp(),
              ...(input.note === undefined ? {} : { note: input.note }),
              ...(input.proposal === undefined ? {} : { proposal: input.proposal }),
            })
          : triageAnnotation(annotation, {
              state: input.state,
              by,
              origin: input.origin ?? "human",
              at: this.timestamp(),
              ...(input.note === undefined ? {} : { note: input.note }),
              ...(body === undefined ? {} : { body }),
              ...(input.proposal === undefined ? {} : { proposal: input.proposal }),
            });
      await this.store.saveAnnotation(document.id, next);
      return next;
    });
  }

  async reply(input: {
    annotationId: string;
    body: string;
    author?: string;
    origin?: AnnotationOrigin;
  }): Promise<Annotation> {
    return this.serialize(async () => {
      const { document, annotation } = await this.findLiveAnnotation(input.annotationId);
      const at = this.timestamp();
      const snapshot = await this.store.readSnapshot(document.id, at);
      const offsetMs = snapshot.sessionStartedAt
        ? Math.max(0, Date.parse(at) - Date.parse(snapshot.sessionStartedAt))
        : 0;
      const next = replyToAnnotation(annotation, {
        author: input.author ?? this.defaultAuthor,
        origin: input.origin ?? "human",
        body: input.body,
        createdAt: at,
        offsetMs,
      });
      await this.store.saveAnnotation(document.id, next);
      return next;
    });
  }

  async resolve(input: {
    annotationId: string;
    resolution: ResolutionState;
    by?: string;
    origin?: AnnotationOrigin;
    note?: string;
  }): Promise<Annotation> {
    return this.serialize(async () => {
      const { document, annotation } = await this.findLiveAnnotation(input.annotationId);
      const next = setResolution(annotation, {
        resolution: input.resolution,
        by: input.by ?? this.defaultAuthor,
        origin: input.origin ?? "human",
        at: this.timestamp(),
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      await this.store.saveAnnotation(document.id, next);
      return next;
    });
  }

  private async currentRevision(document: DocumentRecord): Promise<RevisionRecord> {
    const revisions = await this.store.listRevisions(document.id);
    const current = revisions.find((revision) => revision.id === document.currentRevisionId);
    const fallback = revisions[revisions.length - 1];
    if (!current && !fallback) {
      throw new DocReviewError("not-found", `${document.id} has no revision`);
    }
    return current ?? (fallback as RevisionRecord);
  }

  /** Like findAnnotation, but a deleted remark counts as absent. */
  private async findLiveAnnotation(
    annotationId: string,
  ): Promise<{ document: DocumentRecord; annotation: Annotation }> {
    const found = await this.findAnnotation(annotationId);
    if (isDeleted(found.annotation)) {
      throw new DocReviewError("not-found", `no annotation ${annotationId}`);
    }
    return found;
  }

  /**
   * One person's change to one remark (text, tool, colour, triage, one-click accept,
   * delete, restore). Deleting keeps the record so it can be restored.
   */
  async updateAnnotation(input: {
    annotationId: string;
    patch: unknown;
    expect?: AnnotationExpectation;
    by?: string;
    origin?: AnnotationOrigin;
  }): Promise<Annotation> {
    const patch = parsePatch(input.patch);
    return this.serialize(async () => {
      const { document, annotation } = await this.findAnnotation(input.annotationId);
      const next = updateAnnotation(annotation, patch, {
        by: input.by ?? this.defaultAuthor,
        origin: input.origin ?? "human",
        at: this.timestamp(),
        ...(input.expect === undefined ? {} : { expect: input.expect }),
      });
      if (next !== annotation) {
        await this.store.saveAnnotation(document.id, next);
      }
      return next;
    });
  }

  /** Several changes in one document, applied all together or not at all. */
  async bulkUpdate(input: {
    documentId: string;
    changes: { annotationId: string; patch: unknown; expect?: AnnotationExpectation }[];
    by?: string;
    origin?: AnnotationOrigin;
  }): Promise<{ annotations: Annotation[] }> {
    if (!Array.isArray(input.changes) || input.changes.length === 0) {
      throw new DocReviewError("invalid-input", "a bulk change needs at least one change");
    }
    const changes = input.changes.map((change) => ({
      annotationId: asNonEmptyString(change?.annotationId),
      patch: parsePatch(change?.patch),
      expect: change?.expect,
    }));
    return this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      const at = this.timestamp();
      const { annotations } = await this.store.readSnapshot(document.id, at);
      const byId = new Map(annotations.map((annotation) => [annotation.id, annotation]));
      const touched = new Map<string, Annotation>();
      for (const change of changes) {
        const current = change.annotationId
          ? (touched.get(change.annotationId) ?? byId.get(change.annotationId))
          : undefined;
        if (!current) {
          throw new DocReviewError(
            "not-found",
            `the remark ${String(change.annotationId)} is not in this review`,
          );
        }
        const next = updateAnnotation(current, change.patch, {
          by: input.by ?? this.defaultAuthor,
          origin: input.origin ?? "human",
          at,
          ...(change.expect === undefined ? {} : { expect: change.expect }),
        });
        touched.set(current.id, next);
      }
      const changed = [...touched.values()].filter((next) => next !== byId.get(next.id));
      await this.store.saveAnnotations(document.id, changed);
      return { annotations: [...touched.values()] };
    });
  }

  private async findAnnotation(
    annotationId: string,
  ): Promise<{ document: DocumentRecord; annotation: Annotation }> {
    const documents = await this.store.listDocuments();
    for (const document of documents) {
      const snapshot = await this.store.readSnapshot(document.id, this.timestamp());
      const annotation = snapshot.annotations.find((candidate) => candidate.id === annotationId);
      if (annotation) {
        return { document, annotation };
      }
    }
    throw new DocReviewError("not-found", `no annotation ${annotationId}`);
  }

  async recordVerdict(input: VerdictRequest): Promise<Verdict> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      const annotations = await this.listAnnotations(document.id);
      const revisions = await this.store.listRevisions(document.id);
      const current = revisions.find((r) => r.id === document.currentRevisionId);
      const hashes: Record<string, string> = { [document.name]: document.originSha256 };
      if (current) {
        hashes[`${document.name}#${current.id}`] = current.sha256;
      }
      const verdict = createVerdict({
        decision: input.decision,
        documentHashes: hashes,
        decidedBy: input.decidedBy ?? this.defaultAuthor,
        decidedAt: this.timestamp(),
        annotations,
        ...(input.acknowledgedOpenAnnotations === undefined
          ? {}
          : { acknowledgedOpenAnnotations: input.acknowledgedOpenAnnotations }),
        ...(input.note === undefined ? {} : { note: input.note }),
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
        revisionId: document.currentRevisionId,
      });
      await this.store.saveVerdict(document.id, verdict);
      return verdict;
    });
  }

  /**
   * Builds the edited revision for the formats this change writes back. PDF and docx are
   * named as not-yet-writable instead of producing a file that silently lost its content.
   */
  async prepareRevision(input: {
    documentId: string;
    author?: string;
    note?: string;
  }): Promise<RevisionRecord> {
    const revision = await this.writeRevision(input);
    this.afterIngest(revision.documentId, "revision");
    return revision;
  }

  private async writeRevision(input: {
    documentId: string;
    author?: string;
    note?: string;
  }): Promise<RevisionRecord> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      if (document.format === "docx" || document.format === "pdf") {
        return this.prepareBinaryRevision(document, input);
      }
      if (!TEXT_FORMATS.has(document.format)) {
        throw new DocReviewError(
          "unsupported-format",
          `write-back for ${document.format} is not in this change yet; the accepted remarks and the export remain available`,
        );
      }
      const revisions = await this.store.listRevisions(document.id);
      const base = revisions.find((r) => r.id === document.currentRevisionId);
      if (!base) {
        throw new DocReviewError("not-found", `${document.id} has no base revision`);
      }
      const payload = await this.store.readRevisionPayload(document.id, base);
      const source = decodeText(payload);
      const annotations = await this.listAnnotations(document.id);
      const edits: TextEdit[] = [];
      const skipped: { annotationId: string; reason: string }[] = [];
      for (const annotation of annotations) {
        if (!contributesToRevision(annotation)) {
          continue;
        }
        const anchor = annotation.anchor;
        if (anchor.kind === "document") {
          skipped.push({
            annotationId: annotation.id,
            reason: "a general note addresses no passage of the text",
          });
          continue;
        }
        const replacement = annotation.proposal?.replacement;
        if (replacement === undefined) {
          skipped.push({ annotationId: annotation.id, reason: "no change proposal was recorded" });
          continue;
        }
        if (anchor.kind === "text-quote") {
          if (anchor.fileSha256 !== base.sha256) {
            skipped.push({
              annotationId: annotation.id,
              reason: "the text anchor belongs to an earlier revision",
            });
            continue;
          }
          edits.push({
            id: annotation.id,
            replacement,
            ...(anchor.range === undefined ? { quote: anchor.quote } : { range: anchor.range }),
          });
          continue;
        }
        skipped.push({
          annotationId: annotation.id,
          reason: `a ${anchor.kind} anchor does not address text in this format`,
        });
      }
      const applied = applyTextEdits(source, edits);
      const diff = unifiedDiff(source, applied.text, {
        fromFile: base.payloadName,
        toFile: document.name,
      });
      const bytes = new TextEncoder().encode(applied.text);
      const at = this.timestamp();
      const revision: RevisionRecord = {
        id: `rev_${sha256Hex(bytes).slice(0, 12)}_${newId("r").slice(2, 10)}`,
        documentId: document.id,
        kind: "revision",
        createdAt: at,
        author: input.author ?? this.defaultAuthor,
        baseSha256: base.sha256,
        sha256: sha256Hex(bytes),
        format: document.format,
        payloadName: document.name,
        appliedAnnotationIds: applied.applied,
        skipped: [
          ...skipped,
          ...applied.skipped.map((entry) => ({ annotationId: entry.id, reason: entry.reason })),
        ],
        diff,
        ...(input.note === undefined ? {} : { note: input.note }),
        via: "write-back",
      };
      await this.store.saveRevision(document.id, revision, bytes);
      await this.store.setCurrentRevision(document.id, revision.id);
      await this.markAppliedDone(document.id, revision, base.id, at);
      await this.store.appendEvent(document.id, {
        type: "revision.created",
        at,
        revisionId: revision.id,
        sha256: revision.sha256,
        applied: revision.appliedAnnotationIds.length,
        skipped: revision.skipped.length,
      });
      return revision;
    });
  }

  async recordSpeech(input: {
    documentId: string;
    segments: SpeechSegment[];
    marks?: SpeechMarkRef[];
    granularity?: SpeechGranularity;
    mode?: SpeechMode;
    retentionDays?: number;
    audioPath?: string;
  }): Promise<SpeechSessionRecord> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      await this.store.pruneSpeechSessions(document.id, this.now());
      const mode =
        input.mode ??
        (await this.store.readSnapshot(document.id, this.timestamp())).speechMode ??
        "off";
      const annotations = await this.listAnnotations(document.id);
      const marks: SpeechMarkRef[] =
        input.marks ??
        annotations.map((annotation) => ({
          annotationId: annotation.id,
          offsetMs: annotation.offsetMs,
        }));
      const alignment = alignSpeechToMarks({
        segments: input.segments,
        marks,
        ...(input.granularity === undefined ? {} : { granularity: input.granularity }),
      });
      const session: SpeechSessionRecord = {
        id: newId("spk"),
        documentId: document.id,
        createdAt: this.timestamp(),
        granularity: alignment.granularity,
        segments: input.segments,
        marks,
        alignment,
        retentionDays: input.retentionDays ?? 30,
        mode,
        ...(input.audioPath === undefined ? {} : { audioPath: input.audioPath }),
      };
      await this.store.saveSpeechSession(document.id, session);
      return session;
    });
  }

  /**
   * Remarks a write-back applied are done, like after "Einarbeiten": they leave the
   * "accepted, will be incorporated" queue and are not applied a second time. A failed
   * snapshot write points the document back at its previous revision.
   */
  private async markAppliedDone(
    documentId: string,
    revision: RevisionRecord,
    previousRevisionId: string,
    at: string,
  ): Promise<void> {
    if (revision.appliedAnnotationIds.length === 0) {
      return;
    }
    const snapshot = await this.store.readSnapshot(documentId, at);
    const done = new Set(revision.appliedAnnotationIds);
    const annotations = snapshot.annotations.map((annotation) =>
      done.has(annotation.id) && annotation.resolution === "open"
        ? setResolution(annotation, {
            resolution: "done",
            origin: "human",
            by: revision.author,
            at,
            note: revision.id,
          })
        : annotation,
    );
    try {
      await this.store.writeSnapshot(documentId, { ...snapshot, annotations, updatedAt: at });
    } catch (error) {
      await this.store.setCurrentRevision(documentId, previousRevisionId);
      throw error;
    }
  }

  /** Write-back for the binary formats: Word through OOXML, PDF as an annotated copy. */
  private async prepareBinaryRevision(
    document: DocumentRecord,
    input: { documentId: string; author?: string; note?: string },
  ): Promise<RevisionRecord> {
    const revisions = await this.store.listRevisions(document.id);
    const base = revisions.find((r) => r.id === document.currentRevisionId);
    if (!base) {
      throw new DocReviewError("not-found", `${document.id} has no base revision`);
    }
    const payload = await this.store.readRevisionPayload(document.id, base);
    const annotations = await this.listAnnotations(document.id);
    const contributors = annotations.filter(contributesToRevision);
    const at = this.timestamp();
    const author = input.author ?? this.defaultAuthor;
    let bytes: Uint8Array;
    let applied: string[];
    let skipped: { annotationId: string; reason: string }[];
    let diff: RevisionRecord["diff"];
    if (document.format === "docx") {
      skipped = [];
      const current = contributors.filter(({ id, revisionId, anchor }) => {
        if (
          anchor.kind === "office-range" &&
          (revisionId !== base.id || anchor.fileSha256 !== base.sha256)
        ) {
          skipped.push({
            annotationId: id,
            reason: "the Word range belongs to an earlier revision",
          });
          return false;
        }
        return true;
      });
      const result = await applyDocxAnnotations(payload, current, { author, date: at });
      bytes = result.bytes;
      applied = result.applied;
      skipped.push(...result.skipped);
      if (applied.length > 0) {
        diff = {
          patch: "",
          added: 0,
          removed: 0,
          hunks: 0,
          coarse: `tracked changes: ${applied.length} remark(s), ${result.comments} Word comment(s)`,
        };
      }
    } else {
      const rectangles = contributors.filter((annotation) => annotation.anchor.kind === "pdf-rect");
      const result = await annotatePdf(payload, rectangles, { author, dateIso: at });
      bytes = result.bytes;
      applied = result.applied;
      skipped = [
        ...result.skipped,
        ...contributors
          .filter((annotation) => annotation.anchor.kind !== "pdf-rect")
          .map((annotation) => ({
            annotationId: annotation.id,
            reason: `a ${annotation.anchor.kind} anchor carries no page rectangle to draw`,
          })),
      ];
      if (applied.length > 0) {
        diff = {
          patch: "",
          added: 0,
          removed: 0,
          hunks: 0,
          coarse: `annotated PDF copy: ${applied.length} annotation(s)`,
        };
      }
    }
    const revision: RevisionRecord = {
      id: `rev_${sha256Hex(bytes).slice(0, 12)}_${newId("r").slice(2, 10)}`,
      documentId: document.id,
      kind: "revision",
      createdAt: at,
      author,
      baseSha256: base.sha256,
      sha256: sha256Hex(bytes),
      format: document.format,
      payloadName: document.name,
      appliedAnnotationIds: applied,
      skipped,
      ...(diff === undefined ? {} : { diff }),
      ...(input.note === undefined ? {} : { note: input.note }),
      via: "write-back",
    };
    await this.store.saveRevision(document.id, revision, bytes);
    await this.store.setCurrentRevision(document.id, revision.id);
    await this.markAppliedDone(document.id, revision, base.id, at);
    await this.store.appendEvent(document.id, {
      type: "revision.created",
      at,
      revisionId: revision.id,
      sha256: revision.sha256,
      applied: revision.appliedAnnotationIds.length,
      skipped: revision.skipped.length,
    });
    await this.store.appendEvent(document.id, {
      type: "revision.write-back",
      at,
      format: document.format,
      skipped: revision.skipped.length,
    });
    return revision;
  }

  /** How speech is captured for this review: per-mark dictation or a whole-session recording. */
  async speechMode(documentId: string): Promise<SpeechMode> {
    const document = await this.store.getDocument(documentId);
    const stored = await this.store.readSnapshot(document.id, this.timestamp());
    return stored.speechMode ?? "off";
  }

  async setSpeechMode(input: { documentId: string; mode: SpeechMode }): Promise<{
    documentId: string;
    mode: SpeechMode;
  }> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      await this.store.setSpeechMode(document.id, input.mode);
      return { documentId: document.id, mode: input.mode };
    });
  }

  /** Deletes speech sessions past their retention window; see the stored retentionDays. */
  async enforceSpeechRetention(
    documentId: string,
  ): Promise<{ removed: string[]; files: string[] }> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(documentId);
      return this.store.pruneSpeechSessions(document.id, this.now());
    });
  }

  /** A Workboard request can follow an earlier chat ingest. Keep the original author. */
  async linkIngestCard(documentId: string, origin: IngestOrigin): Promise<void> {
    await this.serialize(async () => {
      const document = await this.store.getDocument(documentId);
      const source = document.sources.at(-1);
      if (!source || source.cardId || !origin.cardId) {
        return;
      }
      await this.store.appendDocumentSource(documentId, {
        ...source,
        ...(reviewOrigin(document).fallback ? origin : {}),
        cardId: origin.cardId,
        kind: "card",
        at: this.timestamp(),
      });
    });
  }

  /** Chat ingress: a file handed over in a conversation becomes a review with a link. */
  async ingestFromChat(input: {
    origin?: IngestOrigin;
    path: string;
    reference?: string;
  }): Promise<{
    document: DocumentRecord;
    revision: RevisionRecord;
    link: string;
  }> {
    const { document, revision } = await this.ingestFromPath({
      path: input.path,
      kind: "chat",
      origin: input.origin,
      ...(input.reference === undefined ? {} : { reference: input.reference }),
    });
    return {
      document,
      revision,
      link: this.reviewLink(document.id),
    };
  }

  async snapshot(documentId: string): Promise<ReviewSnapshot> {
    const document = await this.store.getDocument(documentId);
    const stored = await this.store.readSnapshot(documentId, this.timestamp());
    const revisions = await this.store.listRevisions(documentId);
    const latestSpeech = stored.speech[stored.speech.length - 1];
    const latestVerdict = effectiveVerdict(stored.verdicts, stored.lifecycle ?? []);
    return {
      document: {
        id: document.id,
        name: document.name,
        format: document.format,
        sha256:
          document.format !== "pdf"
            ? (revisions.find((r) => r.id === document.currentRevisionId)?.sha256 ??
              document.originSha256)
            : document.originSha256,
      },
      revisionId: document.currentRevisionId,
      annotations: liveAnnotations(stored.annotations),
      ...(latestVerdict === undefined ? {} : { verdict: latestVerdict }),
      ...(latestSpeech === undefined
        ? {}
        : {
            speech: {
              sessionId: latestSpeech.id,
              granularity: latestSpeech.granularity,
              links: latestSpeech.alignment.links,
              notes: latestSpeech.alignment.notes,
            },
          }),
      revisions: revisions.map((revision) => ({
        id: revision.id,
        sha256: revision.sha256,
        createdAt: revision.createdAt,
        appliedAnnotationIds: revision.appliedAnnotationIds,
        skipped: revision.skipped,
      })),
      ...(await this.presentation(document)),
    };
  }

  async exportReview(input: { documentId: string; format?: "markdown" | "json" }): Promise<{
    format: "markdown" | "json";
    content: string;
    path?: string;
  }> {
    const snapshot = await this.snapshot(input.documentId);
    const format = input.format ?? "markdown";
    const content =
      format === "json" ? `${JSON.stringify(snapshot, null, 2)}\n` : renderReviewMarkdown(snapshot);
    const directory = this.store.documentDir(input.documentId);
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const exportsDir = join(directory, "exports");
    await mkdir(exportsDir, { recursive: true, mode: 0o700 });
    const path = join(exportsDir, format === "json" ? "review.json" : "review.md");
    await writeFile(path, content, { mode: 0o600 });
    await this.store.appendEvent(input.documentId, {
      type: "review.exported",
      at: this.timestamp(),
      format,
      path,
    });
    return { format, content, path };
  }

  async feedback(input: {
    documentId: string;
    note?: string;
  }): Promise<{ text: string; decision: Verdict["decision"] }> {
    const document = await this.store.getDocument(input.documentId);
    const stored = await this.store.readSnapshot(input.documentId, this.timestamp());
    const verdict = effectiveVerdict(stored.verdicts, stored.lifecycle ?? []);
    if (!verdict) {
      throw new DocReviewError("invalid-input", "the feedback text needs a recorded verdict first");
    }
    return {
      decision: verdict.decision,
      text: buildFeedbackText({
        documentName: document.name,
        decision: verdict.decision,
        annotations: liveAnnotations(stored.annotations),
        ...(input.note === undefined ? {} : { note: input.note }),
      }),
    };
  }

  async deliveryPlan(input: {
    documentId: string;
    recipients: DeliveryRecipient[];
    supportedChannels: string[];
    note?: string;
  }): Promise<DeliveryPlan> {
    const { text } = await this.feedback({
      documentId: input.documentId,
      ...(input.note === undefined ? {} : { note: input.note }),
    });
    const revisions = await this.store.listRevisions(input.documentId);
    const latest = revisions[revisions.length - 1];
    const attachments = latest
      ? [{ name: latest.payloadName, path: this.store.revisionDir(input.documentId, latest.id) }]
      : [];
    return planDelivery({
      recipients: input.recipients,
      feedbackText: text,
      attachments,
      supportedChannels: input.supportedChannels,
    });
  }

  async status(documentId: string): Promise<ReviewStatus> {
    // Do not announce a revision while its applied remarks are still being saved.
    await this.writeQueue;
    const document = await this.store.getDocument(documentId);
    const stored = await this.store.readSnapshot(documentId, this.timestamp());
    const live = liveAnnotations(stored.annotations);
    const preAnnotated = stored.annotations.some((annotation) => annotation.origin === "agent");
    return {
      documentId: document.id,
      format: document.format,
      revisionId: document.currentRevisionId,
      prepared: this.preAnnotationRequired ? preAnnotated : true,
      preAnnotated,
      annotations: live.length,
      triage: countByTriage(live),
      openAnnotations: live.filter(isOpen).length,
      verdicts: stored.verdicts.length,
      preAnnotation: await this.preAnnotator.status(document.id),
      review: await this.statusFrom(document, stored, await this.cardFactsFor([document])),
    };
  }

  /**
   * What the current revision changed against the one it was made from, as numbered
   * blocks; shown first after "Einarbeiten". Text formats only.
   */
  async changes(documentId: string): Promise<{
    documentId: string;
    revisionId: string;
    baseRevisionId?: string;
    blocks?: ChangeBlock[];
    reason?: string;
  }> {
    const document = await this.store.getDocument(documentId);
    const current = await this.currentRevision(document);
    const result = { documentId: document.id, revisionId: current.id };
    if (!TEXT_FORMATS.has(document.format)) {
      return { ...result, reason: "only text formats show changes line by line" };
    }
    if (current.kind !== "revision") {
      return { ...result, reason: "the original has no earlier version" };
    }
    const revisions = await this.store.listRevisions(document.id);
    const base = revisions.findLast(
      (candidate) => candidate.sha256 === current.baseSha256 && candidate.id !== current.id,
    );
    if (!base) {
      return { ...result, reason: "the earlier version is not stored" };
    }
    const before = decodeText(await this.store.readRevisionPayload(document.id, base));
    const after = decodeText(await this.store.readRevisionPayload(document.id, current));
    const blocks = changeBlocks(before, after);
    return blocks
      ? { ...result, baseRevisionId: base.id, blocks }
      : { ...result, baseRevisionId: base.id, reason: "the document is too large to compare" };
  }

  /** Takes back single changes of the current revision; writes a new revision, never in place. */
  async revertChanges(input: {
    documentId: string;
    revisionId: string;
    indexes: number[];
    by?: string;
  }): Promise<ReviewActionResult> {
    await this.serialize(async () => {
      const view = await this.changes(input.documentId);
      if (view.revisionId !== input.revisionId) {
        throw new DocReviewError("invalid-input", "the document changed meanwhile; reload it");
      }
      if (!view.blocks) {
        throw new DocReviewError("unsupported-format", view.reason ?? "no changes to take back");
      }
      const known = new Set(
        view.blocks.flatMap((block) => (block.kind === "change" ? [block.index] : [])),
      );
      const indexes = new Set(input.indexes.filter((index) => known.has(index)));
      if (indexes.size === 0) {
        throw new DocReviewError("invalid-input", "name at least one change to take back");
      }
      const document = await this.store.getDocument(input.documentId);
      const current = await this.currentRevision(document);
      const before = decodeText(await this.store.readRevisionPayload(document.id, current));
      const text = revertChanges(view.blocks, indexes);
      const bytes = new TextEncoder().encode(text);
      const sha256 = sha256Hex(bytes);
      const at = this.timestamp();
      const revision: RevisionRecord = {
        id: `rev_${sha256.slice(0, 12)}_${newId("r").slice(2, 10)}`,
        documentId: document.id,
        kind: "revision",
        createdAt: at,
        author: input.by ?? this.defaultAuthor,
        baseSha256: current.sha256,
        sha256,
        format: document.format,
        payloadName: document.name,
        appliedAnnotationIds: [],
        skipped: [],
        diff: unifiedDiff(before, text, { fromFile: current.id, toFile: document.name }),
        note: `${indexes.size} change(s) taken back`,
        via: "write-back",
      };
      await this.store.saveRevision(document.id, revision, bytes);
      await this.store.setCurrentRevision(document.id, revision.id);
      await this.store.appendEvent(document.id, {
        type: "revision.changes-reverted",
        at,
        revisionId: revision.id,
        baseRevisionId: current.id,
        reverted: [...indexes],
      });
    });
    return this.actionResult(input.documentId);
  }

  // ---- Review lifecycle: state, one-click actions, feedback to the creator, archive ----

  /** State, title, origin context and delivery line of one document. */
  private async presentation(document: DocumentRecord): Promise<{
    status: DocumentStatus;
    title: string;
    context: ReviewContext;
    feedback?: FeedbackSummary;
    mail?: MailDraft;
  }> {
    const stored = await this.store.readSnapshot(document.id, this.timestamp());
    const cards = await this.cardFactsFor([document]);
    const cardId = reviewOrigin(document).cardId;
    const card = cardId ? cards.get(cardId) : undefined;
    return {
      status: await this.statusFrom(document, stored, cards),
      title: await this.titleOf(document, card),
      context: this.contextOf(document, card),
      ...this.withFeedback(await this.outbox.forDocument(document.id)),
      ...(await this.mailOf(document).then((mail) => (mail ? { mail } : {}))),
    };
  }

  private async actionResult(documentId: string): Promise<ReviewActionResult> {
    const document = await this.store.getDocument(documentId);
    const { status, feedback } = await this.presentation(document);
    return { documentId, status, ...(feedback ? { feedback } : {}) };
  }

  /** Records an accept on the current revision; callers hold the write queue. */
  private async acceptLocked(
    documentId: string,
    input: { by?: string; auto?: boolean; note?: string; quiet?: boolean },
  ): Promise<Verdict> {
    const document = await this.store.getDocument(documentId);
    const annotations = await this.listAnnotations(document.id);
    const revision = await this.store.readRevision(document.id, document.currentRevisionId);
    const hashes: Record<string, string> = { [document.name]: document.originSha256 };
    if (revision) {
      hashes[`${document.name}#${revision.id}`] = revision.sha256;
    }
    // The click is the acknowledgement: remarks still open stay named in the verdict.
    const verdict = createVerdict({
      decision: "accept",
      documentHashes: hashes,
      decidedBy: input.by ?? this.defaultAuthor,
      decidedAt: this.timestamp(),
      annotations,
      acknowledgedOpenAnnotations: true,
      revisionId: document.currentRevisionId,
      ...(input.note ? { note: input.note } : {}),
      ...(input.auto ? { origin: "auto" as const } : {}),
    });
    // Delivery intent first: a crash after it leaves a delivery whose verdict is missing,
    // which the sender drops; a crash before it leaves neither. Never a silent verdict.
    if (!input.quiet) {
      await this.queueFeedback(document, "accepted", verdict.decidedAt, verdict.decidedAt);
    }
    await this.store.saveVerdict(document.id, verdict);
    return verdict;
  }

  /** Grouping key: the same file in another format from the same origin. */
  private siblingKey(document: DocumentRecord): string {
    const origin = reviewOrigin(document);
    return `${cleanFileName(document.name).toLowerCase()}|${origin.cardId ?? origin.sessionKey ?? ""}`;
  }

  /** The same document in other formats (01-Mietvertrag.pdf next to .docx): decided together. */
  private async siblingsOf(document: DocumentRecord): Promise<DocumentRecord[]> {
    const key = this.siblingKey(document);
    return (await this.store.listDocuments()).filter(
      (candidate) =>
        candidate.id !== document.id &&
        candidate.format !== document.format &&
        this.siblingKey(candidate) === key,
    );
  }

  private async queueFeedback(
    document: DocumentRecord,
    outcome: FeedbackOutcome,
    eventAt: string,
    verdictAt?: string,
    reason?: string,
  ): Promise<void> {
    await this.outbox.enqueue({
      id: feedbackId({
        documentId: document.id,
        outcome,
        revisionId: document.currentRevisionId,
        eventAt,
      }),
      documentId: document.id,
      outcome,
      revisionId: document.currentRevisionId,
      ...(verdictAt ? { verdictAt } : {}),
      ...(reason ? { reason } : {}),
      notBefore: eventAt,
      graceMs: this.feedbackGraceMs,
    });
  }

  /** "Abnehmen": one click, no form. Open remarks stay open and are named in the verdict. */
  async accept(input: {
    documentId: string;
    by?: string;
    /** When given, the accept applies only to this revision (take back + accept). */
    revisionId?: string;
  }): Promise<ReviewActionResult> {
    await this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      if (input.revisionId && document.currentRevisionId !== input.revisionId) {
        throw new DocReviewError(
          "invalid-input",
          "a newer version arrived meanwhile; review it before accepting",
        );
      }
      await this.acceptLocked(document.id, { by: input.by });
      for (const sibling of await this.siblingsOf(document)) {
        await this.acceptLocked(sibling.id, { by: input.by, quiet: true });
      }
    });
    return this.actionResult(input.documentId);
  }

  /** "Zurückgeben" with a short reason; the creator gets it with the feedback. */
  async returnDocument(input: {
    documentId: string;
    reason?: string;
    by?: string;
  }): Promise<ReviewActionResult> {
    const reason = input.reason?.trim().slice(0, 500) || undefined;
    await this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      await this.recordVerdictLocked(
        document,
        {
          decision: "rework",
          decidedBy: input.by ?? this.defaultAuthor,
          acknowledgedOpenAnnotations: true,
          ...(reason ? { note: reason } : {}),
        },
        (verdict) =>
          this.queueFeedback(document, "returned", verdict.decidedAt, verdict.decidedAt, reason),
      );
      for (const sibling of await this.siblingsOf(document)) {
        await this.recordVerdictLocked(sibling, {
          decision: "rework",
          decidedBy: input.by ?? this.defaultAuthor,
          acknowledgedOpenAnnotations: true,
          ...(reason ? { note: reason } : {}),
        });
      }
    });
    return this.actionResult(input.documentId);
  }

  private async recordVerdictLocked(
    document: DocumentRecord,
    input: {
      decision: VerdictDecision;
      decidedBy: string;
      acknowledgedOpenAnnotations?: boolean;
      note?: string;
    },
    beforeSave?: (verdict: Verdict) => Promise<void>,
  ): Promise<Verdict> {
    const annotations = await this.listAnnotations(document.id);
    const revision = await this.store.readRevision(document.id, document.currentRevisionId);
    const hashes: Record<string, string> = { [document.name]: document.originSha256 };
    if (revision) {
      hashes[`${document.name}#${revision.id}`] = revision.sha256;
    }
    const verdict = createVerdict({
      decision: input.decision,
      documentHashes: hashes,
      decidedBy: input.decidedBy,
      decidedAt: this.timestamp(),
      annotations,
      revisionId: document.currentRevisionId,
      ...(input.acknowledgedOpenAnnotations ? { acknowledgedOpenAnnotations: true } : {}),
      ...(input.note ? { note: input.note } : {}),
    });
    await beforeSave?.(verdict);
    await this.store.saveVerdict(document.id, verdict);
    return verdict;
  }

  /** "Wieder öffnen": the verdict stops counting. A creator who was told hears about it. */
  async reopen(input: { documentId: string; by?: string }): Promise<ReviewActionResult> {
    await this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      const at = this.timestamp();
      // A decision on a format group may have been reported through any of its members.
      const group = [document, ...(await this.siblingsOf(document))];
      const records: FeedbackRecord[] = [];
      for (const member of group) {
        records.push(...(await this.outbox.forDocument(member.id)));
      }
      records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      let told = false;
      for (const record of records) {
        if (record.outcome === "reopened") {
          continue;
        }
        if (!(await this.outbox.cancel(record.id)) && record.state !== "cancelled") {
          told = true;
        }
      }
      for (const target of group) {
        await this.store.appendLifecycle(target.id, {
          type: "reopened",
          at,
          by: input.by ?? this.defaultAuthor,
        });
      }
      const last = records.findLast((record) => record.outcome !== "reopened");
      if (
        told &&
        last &&
        !records.some(
          (record) => record.outcome === "reopened" && record.createdAt > last.createdAt,
        )
      ) {
        const reported = group.find((member) => member.id === last.documentId) ?? document;
        await this.queueFeedback(reported, "reopened", at);
      }
    });
    return this.actionResult(input.documentId);
  }

  /**
   * Ctrl+Z after "Abnehmen"/"Zurückgeben": withdraws the verdict while the creator has not
   * been told yet. Once the feedback went out, use "Wieder öffnen" instead.
   */
  async withdraw(input: { documentId: string; by?: string }): Promise<ReviewActionResult> {
    await this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      const stored = await this.store.readSnapshot(document.id, this.timestamp());
      const current = await this.statusFrom(document, stored);
      if (current.state === "released") {
        // A release not yet handed over is taken back like an accept.
        const records = await this.outbox.forDocument(document.id);
        let handedOver = false;
        for (const record of records) {
          if (record.outcome === "release" && record.state !== "cancelled") {
            if (!(await this.outbox.cancel(record.id)) && record.state !== "pending") {
              handedOver = true;
            }
          }
        }
        if (handedOver) {
          throw new DocReviewError(
            "invalid-input",
            "the release was already handed over; ask main to stop it",
          );
        }
        await this.store.appendLifecycle(document.id, {
          type: "reopened",
          at: this.timestamp(),
          by: input.by ?? this.defaultAuthor,
        });
        return;
      }
      const verdict = effectiveVerdict(stored.verdicts, stored.lifecycle ?? []);
      if (!verdict) {
        throw new DocReviewError("invalid-input", "there is no decision to undo");
      }
      const records = await this.outbox.forDocument(document.id);
      const record = records.find((candidate) => candidate.verdictAt === verdict.decidedAt);
      if (record && record.state !== "cancelled" && !(await this.outbox.cancel(record.id))) {
        throw new DocReviewError(
          "invalid-input",
          "the creator was already told; use Reopen to take the decision back",
        );
      }
      await this.store.appendLifecycle(document.id, {
        type: "verdict-withdrawn",
        at: this.timestamp(),
        by: input.by ?? this.defaultAuthor,
        verdictAt: verdict.decidedAt,
      });
      // The other formats were decided in the same click; they are taken back with it.
      for (const sibling of await this.siblingsOf(document)) {
        const theirs = await this.store.readSnapshot(sibling.id, this.timestamp());
        const own = effectiveVerdict(theirs.verdicts, theirs.lifecycle ?? []);
        if (own && own.decision === verdict.decision) {
          await this.store.appendLifecycle(sibling.id, {
            type: "verdict-withdrawn",
            at: this.timestamp(),
            by: input.by ?? this.defaultAuthor,
            verdictAt: own.decidedAt,
          });
        }
      }
    });
    return this.actionResult(input.documentId);
  }

  /** Recorded when the reviewer starts "Einarbeiten" (optionally "und abnehmen"). */
  async incorporate(input: {
    documentId: string;
    accept?: boolean;
    by?: string;
    revisionId?: string;
    requestId?: string;
    cancelRequestId?: string;
  }): Promise<ReviewActionResult> {
    await this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      const baseRevisionId = document.currentRevisionId;
      if (input.revisionId !== undefined && input.revisionId !== baseRevisionId) {
        throw new DocReviewError("invalid-input", "Revision changed; reload before incorporating");
      }
      const { requestId, cancelRequestId } = input;
      if (requestId !== undefined && cancelRequestId !== undefined) {
        throw new DocReviewError("invalid-input", "Cannot start and cancel in one request");
      }
      const id = requestId ?? cancelRequestId;
      if (id !== undefined) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
          throw new DocReviewError("invalid-input", "Expected a UUID v4 request identifier");
        }
        const at = this.timestamp();
        const { lifecycle = [] } = await this.store.readSnapshot(document.id, at);
        if (cancelRequestId !== undefined) {
          if (latestIncorporation(lifecycle, baseRevisionId)?.requestId === cancelRequestId) {
            await this.store.appendLifecycle(document.id, {
              type: "incorporate-cancelled",
              at,
              by: input.by ?? this.defaultAuthor,
              baseRevisionId,
              requestId: cancelRequestId,
            });
          }
          return;
        }
        if (lifecycle.some((entry) => entry.type === "incorporate" && entry.requestId === id)) {
          throw new DocReviewError("invalid-input", "Incorporation request already recorded");
        }
      }
      await this.store.appendLifecycle(document.id, {
        type: "incorporate",
        requestId,
        at: this.timestamp(),
        by: input.by ?? this.defaultAuthor,
        baseRevisionId: document.currentRevisionId,
        accept: input.accept === true,
      });
    });
    return this.actionResult(input.documentId);
  }

  /**
   * "Freigeben und senden" for a mail draft: OpenReview never sends. It hands the release,
   * bound to exactly this text (sha256), to main, who checks, sends and confirms with
   * `confirmSent`. Any later change of the text makes the release void.
   */
  async release(input: {
    documentId: string;
    revisionId: string;
    sha256: string;
    by?: string;
  }): Promise<ReviewActionResult> {
    await this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      if (!(await this.mailOf(document))) {
        throw new DocReviewError(
          "invalid-input",
          "only a mail draft (To/Subject at the top) can be released for sending",
        );
      }
      const revision = await this.currentRevision(document);
      // Only the version the reviewer looked at may be released.
      if (revision.id !== input.revisionId || revision.sha256 !== input.sha256) {
        throw new DocReviewError(
          "invalid-input",
          "the draft changed since you opened it; reload it and release again",
        );
      }
      const stored = await this.store.readSnapshot(document.id, this.timestamp());
      const current = await this.statusFrom(document, stored);
      if (current.state === "released" && current.release?.sha256 === revision.sha256) {
        return;
      }
      const at = this.timestamp();
      await this.store.appendLifecycle(document.id, {
        type: "release",
        at,
        by: input.by ?? this.defaultAuthor,
        revisionId: revision.id,
        sha256: revision.sha256,
      });
      await this.queueFeedback(document, "release", at);
    });
    return this.actionResult(input.documentId);
  }

  /** main confirms the sending of a released draft; refused when the text changed since. */
  async confirmSent(input: {
    documentId: string;
    sha256: string;
    by?: string;
  }): Promise<ReviewActionResult> {
    await this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      const stored = await this.store.readSnapshot(document.id, this.timestamp());
      const current = await this.statusFrom(document, stored);
      const revision = await this.currentRevision(document);
      if (
        current.state !== "released" ||
        current.release?.sha256 !== input.sha256 ||
        revision.sha256 !== input.sha256
      ) {
        throw new DocReviewError(
          "invalid-input",
          "no valid release for this text: it changed after the release or was not released",
        );
      }
      await this.acceptLocked(document.id, { by: input.by ?? "main", note: "Gesendet" });
    });
    return this.actionResult(input.documentId);
  }

  /** "Erneut senden" for a failed or waiting delivery. */
  async retryFeedback(input: { deliveryId: string }): Promise<FeedbackSummary | undefined> {
    const record = await this.outbox.retry(input.deliveryId);
    return record ? summarizeFeedback([record]) : undefined;
  }

  /** Moves documents to the archive (the cleanup script's layout); nothing is deleted. */
  async archive(input: {
    documentIds: string[];
    reason?: string;
    /** The automatic sweep archives exactly the documents it found due. */
    exactly?: boolean;
  }): Promise<{ archived: ArchivedDocument[] }> {
    const named = [...new Set(input.documentIds)];
    const ids = new Set(named);
    for (const id of input.exactly ? [] : named) {
      for (const sibling of await this.siblingsOf(await this.store.getDocument(id))) {
        ids.add(sibling.id);
      }
    }
    return this.serialize(() =>
      withHygieneLock(
        this.store.root,
        () =>
          archiveDocuments(
            this.store.root,
            [...ids].map((id) => ({ id, reason: input.reason ?? "owner-ui" })),
            this.now(),
          ),
        { log: this.log },
      ),
    );
  }

  async restore(input: { documentId: string }): Promise<ReviewActionResult> {
    await this.serialize(() =>
      withHygieneLock(
        this.store.root,
        () => restoreDocument(this.store.root, input.documentId, this.now()),
        { log: this.log },
      ),
    );
    return this.actionResult(input.documentId);
  }

  async archived(): Promise<{ archived: ArchivedDocument[] }> {
    return { archived: await listArchived(this.store.root) };
  }

  /**
   * Accepted documents move to the archive after the done period, once their feedback has
   * gone out (a pending delivery keeps the document in place until it is booked).
   */
  async sweepArchive(): Promise<string[]> {
    if (this.autoArchiveMs <= 0) {
      return [];
    }
    const now = this.now().getTime();
    const due: string[] = [];
    for (const row of await this.listDocuments()) {
      const archiveAt = row.review.archiveAt;
      const sending =
        row.feedback &&
        (row.feedback.state === "pending" ||
          row.feedback.state === "sending" ||
          row.feedback.state === "failed");
      if (
        row.review.state === "accepted" &&
        archiveAt &&
        Date.parse(archiveAt) <= now &&
        !sending
      ) {
        due.push(row.id);
      }
    }
    if (due.length > 0) {
      await this.archive({ documentIds: due, reason: "accepted-24h", exactly: true });
    }
    return due;
  }

  /** What the navigation shows: how many documents wait, which revisions are ready. */
  async attention(): Promise<{ waiting: number; revised: { id: string; title: string }[] }> {
    const rows = await this.listDocuments();
    // A format group counts once, the same way the list shows it.
    const groups = new Map<string, DocumentListRow[]>();
    for (const row of rows) {
      const key = row.siblingOf ?? row.id;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const waitingGroups = [...groups.values()].filter((members) =>
      members.some((row) => row.review.group === "waiting"),
    );
    const waiting = rows.filter((row) => row.review.group === "waiting");
    return {
      waiting: waitingGroups.length,
      revised: waiting
        .filter((row) => row.review.state === "revised")
        .map((row) => ({ id: row.id, title: row.title })),
    };
  }

  /** Sends every due delivery now (also what the background timer calls). */
  async deliverFeedback(): Promise<void> {
    await this.outbox.tick();
  }

  async feedbackRecords(documentId: string): Promise<FeedbackRecord[]> {
    return this.outbox.forDocument(documentId);
  }

  /** Plugin stop: no background work, pre-review or timer outlives the service. */
  async stop(): Promise<void> {
    this.stopBackground();
    await this.preAnnotator.stop();
  }

  /** Background work: the feedback outbox and the archive sweep. */
  startBackground(wrap?: (run: () => Promise<void>) => Promise<void>): void {
    this.stopBackground();
    this.outbox.start(15_000, wrap);
    const sweep = () => {
      const run = async () => {
        await this.sweepArchive().catch((error: unknown) =>
          this.log(`auto-archive failed: ${docReviewErrorMessage(error)}`),
        );
      };
      void (wrap ? wrap(run) : run());
    };
    this.archiveTimer = setInterval(sweep, 10 * 60_000);
    this.archiveTimer.unref?.();
  }

  stopBackground(): void {
    this.outbox.stop();
    if (this.archiveTimer) {
      clearInterval(this.archiveTimer);
      this.archiveTimer = undefined;
    }
  }

  /** The index record of a document, also after it moved to the archive. */
  private async recordAnywhere(documentId: string): Promise<DocumentRecord | undefined> {
    const active = await this.store.getDocument(documentId).catch(() => undefined);
    if (active) {
      return active;
    }
    return findArchivedRecord(this.store.root, (record) => record.id === documentId);
  }

  /** The document's directory, in the store or (archived meanwhile) in the archive. */
  private async documentDirAnywhere(documentId: string): Promise<string | undefined> {
    const active = await this.store.getDocument(documentId).then(
      () => true,
      () => false,
    );
    return active
      ? this.store.documentDir(documentId)
      : archivedDocumentDir(this.store.root, documentId);
  }

  private async revisionAnywhere(
    documentId: string,
    revisionId: string,
  ): Promise<RevisionRecord | undefined> {
    const directory = await this.documentDirAnywhere(documentId);
    if (!directory || !/^[A-Za-z0-9_-]+$/u.test(revisionId)) {
      return undefined;
    }
    const raw = await fsp
      .readFile(nodePath.join(directory, "revisions", revisionId, "manifest.json"), "utf8")
      .catch(() => undefined);
    return raw ? (JSON.parse(raw) as RevisionRecord) : undefined;
  }

  private async snapshotAnywhere(
    documentId: string,
  ): Promise<{ verdicts: Verdict[]; lifecycle?: LifecycleEntry[] } | undefined> {
    const directory = await this.documentDirAnywhere(documentId);
    const raw = directory
      ? await fsp.readFile(nodePath.join(directory, "snapshot.json"), "utf8").catch(() => undefined)
      : undefined;
    return raw
      ? (JSON.parse(raw) as { verdicts: Verdict[]; lifecycle?: LifecycleEntry[] })
      : undefined;
  }

  /** Books one delivery: card comment/request/move, then one wake of the creator. */
  private async sendFeedback(record: FeedbackRecord, save: () => Promise<void>): Promise<void> {
    const document = await this.recordAnywhere(record.documentId);
    if (!document) {
      throw new DocReviewError("not-found", `no review document ${record.documentId}`);
    }
    const origin = reviewOrigin(document);
    const active = await this.store.getDocument(document.id).then(
      () => true,
      () => false,
    );
    const revision = await this.revisionAnywhere(document.id, record.revisionId);
    const revised = revision?.kind === "revision" ? revision : undefined;
    const directory = await this.documentDirAnywhere(document.id);
    const revisionPath =
      revised && directory
        ? nodePath.join(
            directory,
            "revisions",
            revised.id,
            "payload",
            nodePath.basename(revised.payloadName),
          )
        : undefined;
    const title = await this.titleOf(document, undefined).catch(() => document.name);
    const siblings = active ? await this.siblingsOf(document) : [];
    const facts = {
      type: "docreview.feedback",
      outcome: record.outcome,
      document: title,
      fileName: document.name,
      documentId: document.id,
      revisionId: record.revisionId,
      ...(revised
        ? {
            applied: revised.appliedAnnotationIds.length,
            skipped: revised.skipped.filter((entry) => !entry.noChange).length,
            noChange: revised.skipped.filter((entry) => entry.noChange).length,
          }
        : {}),
      ...(revisionPath ? { newVersionPath: revisionPath } : {}),
      ...(record.reason ? { reason: record.reason } : {}),
      ...(origin.cardId ? { cardId: origin.cardId } : {}),
      ...(siblings.length ? { alsoFiles: siblings.map((sibling) => sibling.name) } : {}),
      link: this.reviewLink(document.id),
    };
    if (record.outcome === "release") {
      // A release goes to main (check and send), never to the creator or the card.
      if (!this.feedbackPorts.wake || record.steps.wake) {
        return;
      }
      // The release must still be the current one for exactly this text; a changed or
      // withdrawn draft ends the delivery without a word to main.
      const current = active
        ? await this.store.readRevision(document.id, record.revisionId)
        : undefined;
      const status = active
        ? await this.statusFrom(
            document,
            await this.store.readSnapshot(document.id, this.timestamp()),
          )
        : undefined;
      if (
        !current ||
        document.currentRevisionId !== record.revisionId ||
        status?.state !== "released" ||
        status.release?.sha256 !== current.sha256
      ) {
        record.superseded = "the release is no longer current";
        return;
      }
      const payload = await this.store.readRevisionPayload(document.id, current);
      const mail = mailDraftOf(new TextDecoder().decode(payload.slice(0, 8192)));
      await this.feedbackPorts.wake({
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: `docreview:feedback:${record.id}`,
        text: feedbackWakeText(record, {
          ...facts,
          type: "docreview.release",
          ...(current
            ? {
                sha256: current.sha256,
                newVersionPath: this.store.revisionPayloadPath(document.id, current),
              }
            : {}),
          ...(mail
            ? { to: mail.to, ...(mail.cc ? { cc: mail.cc } : {}), subject: mail.subject }
            : {}),
        }),
      });
      record.steps.wake = true;
      record.target = { kind: "session", sessionKey: "agent:main:main", agentId: "main" };
      await save();
      return;
    }
    if ((record.outcome === "accepted" || record.outcome === "returned") && record.verdictAt) {
      // Only a decision that still counts is reported (not withdrawn, not reopened, saved).
      const stored = await this.snapshotAnywhere(document.id);
      const verdict = stored
        ? effectiveVerdict(stored.verdicts, stored.lifecycle ?? [])
        : undefined;
      if (!record.steps.card && !record.steps.wake && verdict?.decidedAt !== record.verdictAt) {
        record.superseded = "the decision is no longer current";
        return;
      }
    }
    if (origin.cardId && this.feedbackPorts.cardFeedback && !record.steps.card) {
      const payload = revisionPath
        ? new Uint8Array(await fsp.readFile(revisionPath).catch(() => new Uint8Array()))
        : undefined;
      try {
        const result = await this.feedbackPorts.cardFeedback({
          cardId: origin.cardId,
          documentId: document.id,
          deliveryId: record.id.replace(/^fb_/u, ""),
          outcome: record.outcome as CardFeedbackInput["outcome"],
          body:
            feedbackCardText(
              record as FeedbackRecord & { outcome: CardFeedbackInput["outcome"] },
              title,
              revised,
            ) +
            (siblings.length
              ? `\nGilt auch für: ${siblings.map((sibling) => sibling.name).join(", ")}`
              : ""),
          ...(payload && revised
            ? {
                attachment: {
                  fileName: revised.payloadName,
                  contentBase64: Buffer.from(payload).toString("base64"),
                },
              }
            : {}),
          link: this.reviewLink(document.id),
          ...(siblings.length ? { alsoDocumentIds: siblings.map((sibling) => sibling.id) } : {}),
        });
        record.target = {
          kind: "card",
          cardId: origin.cardId,
          ...(result.wakeSessionKey ? { sessionKey: result.wakeSessionKey } : {}),
          ...(result.agentId ? { agentId: result.agentId } : {}),
        };
      } catch (error) {
        // A deleted card cannot take the result; the creator's session still can.
        if (!/card not found/iu.test(docReviewErrorMessage(error))) {
          throw error;
        }
        record.detail = "card no longer exists";
      }
      record.steps.card = true;
      await save();
    }
    if (!record.steps.wake && this.feedbackPorts.wake) {
      const target = await this.wakeTarget(record.target?.sessionKey, origin);
      await this.feedbackPorts.wake({
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        idempotencyKey: `docreview:feedback:${record.id}`,
        text: feedbackWakeText(record, facts),
      });
      record.steps.wake = true;
      record.target = {
        ...(record.target ?? { kind: "session" }),
        sessionKey: target.sessionKey,
        agentId: target.agentId,
      };
      await save();
    }
  }

  /** The creator's session; gone -> that agent's main session; no origin -> main. */
  private async wakeTarget(
    cardSession: string | undefined,
    origin: ReturnType<typeof reviewOrigin>,
  ): Promise<{ agentId: string; sessionKey: string }> {
    const exists = this.feedbackPorts.sessionExists;
    const candidates = [
      cardSession,
      origin.sessionKey,
      origin.fallback ? undefined : `agent:${origin.agentId}:main`,
      "agent:main:main",
    ].filter((key): key is string => Boolean(key));
    for (const sessionKey of candidates) {
      const agentId = parseAgentSessionKey(sessionKey)?.agentId;
      if (!agentId) {
        continue;
      }
      if (!exists || sessionKey === "agent:main:main" || (await exists(agentId, sessionKey))) {
        return { agentId, sessionKey };
      }
    }
    return { agentId: "main", sessionKey: "agent:main:main" };
  }
}

export function createDocReviewService(
  options: DocReviewServiceOptions & { now?: () => Date },
): DocReviewService {
  return new DocReviewService(options);
}
