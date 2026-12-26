import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { archiveDocuments, listArchived, restoreDocument, withHygieneLock } from "./archive.js";
import { buildFeedbackText, renderReviewMarkdown } from "./domain/review.js";
import { deriveStatus } from "./domain/status.js";
import type { CardFacts, CardFeedbackInput, FeedbackPorts } from "./lifecycle.js";
import { cleanFileName, displayTitle } from "./lifecycle.js";
import { createDocReviewService, type DocReviewService } from "./service.js";

const encoder = new TextEncoder();
let root: string;
let clock: Date;
const now = () => clock;

function advance(ms: number) {
  clock = new Date(clock.getTime() + ms);
}

type Sent = {
  cards: CardFeedbackInput[];
  wakes: { sessionKey: string; key: string; text: string }[];
};

function ports(sent: Sent, options: { failCard?: number } = {}): FeedbackPorts {
  let failures = options.failCard ?? 0;
  return {
    async cardFeedback(input) {
      if (failures > 0) {
        failures -= 1;
        throw new Error("workboard unavailable");
      }
      sent.cards.push(input);
      return { wakeSessionKey: "agent:ops:card-session", agentId: "ops" };
    },
    async wake(input) {
      sent.wakes.push({
        sessionKey: input.sessionKey,
        key: input.idempotencyKey,
        text: input.text,
      });
    },
    async sessionExists(_agentId, sessionKey) {
      return sessionKey !== "agent:writer:gone";
    },
  };
}

function service(sent: Sent, extra: Parameters<typeof createDocReviewService>[0] | object = {}) {
  return createDocReviewService({
    dataDir: root,
    fileRoots: [root],
    now,
    preAnnotation: {
      enabled: false,
      fallbackModels: [],
      thinking: "off",
      maxChars: 1000,
      maxSuggestions: 1,
      timeoutSeconds: 1,
      onRevision: false,
    },
    feedback: ports(sent),
    ...extra,
  });
}

async function ingest(svc: DocReviewService, text: string, origin = {}, reference = "chat:one") {
  return svc.ingestBytesIdempotent({
    name: "brief-1a29cfeddea5ee6a.md",
    bytes: encoder.encode(text),
    reference,
    origin,
  });
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-status-"));
  clock = new Date("2026-12-22T10:00:00.000Z");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("derived review state", () => {
  const base = {
    documentCreatedAt: "2026-12-20T10:00:00.000Z",
    documentName: "a.md",
    current: {
      id: "rev_original_x",
      kind: "original" as const,
      createdAt: "2026-12-20T10:00:00.000Z",
      byReviewer: false,
      applied: 0,
      skipped: 0,
    },
    annotations: [],
    verdicts: [],
    lifecycle: [],
    technical: false,
    now: new Date("2026-12-22T10:00:00.000Z"),
    autoArchiveMs: 86_400_000,
    incorporateTimeoutMs: 3_600_000,
  };

  it("gives an untouched legacy document the state new and an old accept the state accepted", () => {
    expect(deriveStatus(base)).toMatchObject({ state: "new", group: "waiting" });
    // A verdict from before this change names its revision only in the hash key.
    const legacy = deriveStatus({
      ...base,
      verdicts: [
        {
          decision: "accept",
          documentHashes: { "a.md": "s", "a.md#rev_original_x": "s" },
          unresolvedAnnotationIds: [],
          decidedBy: "operator",
          decidedAt: "2026-12-21T10:00:00.000Z",
          acknowledgedOpenAnnotations: false,
        },
      ],
    });
    expect(legacy).toMatchObject({
      state: "accepted",
      group: "done",
      archiveAt: "2026-12-22T10:00:00.000Z",
    });
  });

  it("lists a technical attachment apart until the reviewer touches it", () => {
    expect(deriveStatus({ ...base, technical: true }).group).toBe("technical");
    const touched = deriveStatus({
      ...base,
      technical: true,
      lifecycle: [{ type: "reopened", at: "2026-12-21T10:00:00.000Z", by: "operator" }],
    });
    expect(touched).toMatchObject({ state: "in-review", group: "waiting" });
    expect(touched.technical).toBeUndefined();
  });

  it("shows a new version after the last remark as revised and a stale incorporate as open", () => {
    const remark = {
      history: [
        { at: "2026-12-21T09:00:00.000Z", by: "operator", origin: "human", action: "created" },
      ],
    } as never;
    const revised = deriveStatus({
      ...base,
      annotations: [remark],
      current: {
        ...base.current,
        id: "rev_2",
        kind: "revision",
        createdAt: "2026-12-21T12:00:00.000Z",
        applied: 2,
        skipped: 1,
      },
    });
    expect(revised).toMatchObject({ state: "revised", applied: 2, skipped: 1 });
    const stale = deriveStatus({
      ...base,
      lifecycle: [
        {
          type: "incorporate",
          at: "2026-12-22T07:00:00.000Z",
          by: "operator",
          baseRevisionId: "rev_original_x",
          accept: true,
        },
      ],
    });
    expect(stale).toMatchObject({ state: "in-review", incorporate: { stale: true } });
  });
});

describe("one-click decisions and the feedback outbox", () => {
  it("accepts with one click, tells the session once after the grace period, and survives a restart", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const first = service(sent);
    await first.init();
    const { document } = await ingest(first, "# Antrag\n\nText", {
      agentId: "writer",
      sessionKey: "agent:writer:chat-1",
    });
    const accepted = await first.accept({ documentId: document.id });
    expect(accepted.status.state).toBe("accepted");
    expect(accepted.feedback).toMatchObject({ state: "pending", outcome: "accepted" });
    await first.deliverFeedback();
    expect(sent.wakes).toHaveLength(0);
    advance(61_000);
    // A second instance on the same store (Gateway restart) sends exactly once.
    const second = service(sent);
    await second.init();
    await Promise.all([first.deliverFeedback(), second.deliverFeedback()]);
    await second.deliverFeedback();
    expect(sent.wakes.map((wake) => wake.sessionKey)).toEqual(["agent:writer:chat-1"]);
    expect(sent.wakes[0]?.text).toContain('"outcome":"accepted"');
    const rows = await second.listDocuments();
    expect(rows[0]?.feedback).toMatchObject({ state: "delivered" });
    expect(rows[0]?.title).toBe("Antrag");
  });

  it("withdraws an accept with Ctrl+Z before anybody is told", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const svc = service(sent);
    await svc.init();
    const { document } = await ingest(svc, "Text");
    await svc.accept({ documentId: document.id });
    const undone = await svc.withdraw({ documentId: document.id });
    expect(undone.status.state).toBe("in-review");
    advance(120_000);
    await svc.deliverFeedback();
    expect(sent.wakes).toHaveLength(0);
    expect(undone.feedback).toBeUndefined();
  });

  it("refuses the withdraw once the creator was told and reports a reopen once", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const svc = service(sent);
    await svc.init();
    const { document } = await ingest(svc, "Text", {
      agentId: "main",
      sessionKey: "agent:main:main",
    });
    await svc.returnDocument({ documentId: document.id, reason: "Quellen fehlen" });
    advance(61_000);
    await svc.deliverFeedback();
    expect(sent.wakes[0]?.text).toContain("Quellen fehlen");
    await expect(svc.withdraw({ documentId: document.id })).rejects.toThrow(/already told/u);
    const reopened = await svc.reopen({ documentId: document.id });
    expect(reopened.status.state).toBe("in-review");
    advance(61_000);
    await svc.deliverFeedback();
    expect(sent.wakes.map((wake) => JSON.parse(wake.text.split("\n")[1]!).outcome)).toEqual([
      "returned",
      "reopened",
    ]);
  });

  it("books a card once, retries a failure with backoff and wakes the card's watcher", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const svc = service(sent, { feedback: ports(sent, { failCard: 1 }) });
    await svc.init();
    const { document } = await ingest(svc, "Text", { agentId: "ops", cardId: "card-1" });
    await svc.accept({ documentId: document.id });
    advance(61_000);
    await svc.deliverFeedback();
    let rows = await svc.listDocuments();
    expect(rows[0]?.feedback).toMatchObject({
      state: "pending",
      attempts: 1,
      lastError: "workboard unavailable",
    });
    advance(31_000);
    await svc.deliverFeedback();
    await svc.deliverFeedback();
    expect(sent.cards).toHaveLength(1);
    expect(sent.cards[0]).toMatchObject({ cardId: "card-1", outcome: "accepted" });
    expect(sent.cards[0]?.body).toContain("abgenommen");
    expect(sent.wakes.map((wake) => wake.sessionKey)).toEqual(["agent:ops:card-session"]);
    rows = await svc.listDocuments();
    expect(rows[0]?.feedback).toMatchObject({ state: "delivered", target: { kind: "card" } });
  });

  it("falls back to the agent's main session when the creating session is gone", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const svc = service(sent);
    await svc.init();
    const { document } = await ingest(svc, "Text", {
      agentId: "writer",
      sessionKey: "agent:writer:gone",
    });
    await svc.accept({ documentId: document.id });
    advance(61_000);
    await svc.deliverFeedback();
    expect(sent.wakes.map((wake) => wake.sessionKey)).toEqual(["agent:writer:main"]);
  });

  it("rejects stale starts and never revives older auto-accept when cancelling", async () => {
    const svc = service({ cards: [], wakes: [] });
    await svc.init();
    const { document } = await ingest(svc, "Alpha beta", { agentId: "writer" });
    const documentId = document.id;
    const revisionId = document.currentRevisionId;
    const first = randomUUID();
    const second = randomUUID();
    await expect(
      svc.incorporate({ documentId, revisionId: "old", requestId: first }),
    ).rejects.toThrow("Revision changed");
    expect((await svc.reviewStatus(documentId)).state).toBe("new");
    const remark = await svc.createAnnotation({
      documentId,
      tool: "note",
      body: "Uppercase",
      general: true,
    });
    await svc.incorporate({ documentId, revisionId, requestId: first, accept: true });
    await svc.incorporate({ documentId, revisionId, requestId: second, accept: true });
    expect((await svc.incorporate({ documentId, cancelRequestId: first })).status.state).toBe(
      "incorporating",
    );
    await svc.incorporate({ documentId, cancelRequestId: second });
    expect(
      (await svc.incorporate({ documentId, cancelRequestId: second })).status.incorporate,
    ).toBeUndefined();
    advance(1000);
    const read = await svc.readDocument(documentId);
    await svc.revise(
      {
        documentId,
        revisionId,
        reviewToken: read.reviewToken,
        text: "Alpha Beta",
        appliedAnnotationIds: [remark.id],
        skipped: [],
      },
      "writer",
    );
    expect((await svc.reviewStatus(documentId)).state).toBe("revised");
  });

  it("keeps an intervening decision and its queued feedback on dispatch failure", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const svc = service(sent);
    await svc.init();
    const { document } = await ingest(svc, "Text", {
      agentId: "writer",
      sessionKey: "agent:writer:chat-1",
    });
    const documentId = document.id;
    const requestId = randomUUID();
    await svc.incorporate({ documentId, requestId, accept: true });
    advance(1);
    const decision = await svc.accept({ documentId });
    const result = await svc.incorporate({ documentId, cancelRequestId: requestId });
    expect(result.status.state).toBe("accepted");
    expect(result.feedback).toEqual(decision.feedback);
    advance(61_000);
    await svc.deliverFeedback();
    expect(sent.wakes).toHaveLength(1);
    expect(sent.wakes[0]?.text).toContain('"outcome":"accepted"');
  });

  it.each(["legacy", "matching", "aborted", "unrelated"])(
    "binds automatic acceptance to the dispatched request (%s)",
    async (mode) => {
      const sent: Sent = { cards: [], wakes: [] };
      const svc = service(sent);
      await svc.init();
      const { document } = await ingest(svc, "Alpha beta", { agentId: "writer" });
      const remark = await svc.createAnnotation({
        documentId: document.id,
        tool: "comment",
        body: "Beta gross",
        quote: "beta",
        range: { start: 6, end: 10 },
      });
      const requestId = mode === "legacy" ? undefined : randomUUID();
      const incorporating = await svc.incorporate({
        documentId: document.id,
        requestId,
        accept: true,
      });
      expect(incorporating.status.state).toBe("incorporating");
      const read = await svc.readDocument(document.id);
      await svc.revise(
        {
          documentId: document.id,
          revisionId: read.currentRevision.id,
          reviewToken: read.reviewToken,
          requestId:
            mode === "aborted" ? undefined : mode === "unrelated" ? randomUUID() : requestId,
          text: "Alpha Beta",
          appliedAnnotationIds: [remark.id],
          skipped: [],
        },
        "writer",
      );
      const status = await svc.reviewStatus(document.id);
      if (mode === "aborted" || mode === "unrelated") {
        expect(status.notAccepted).toEqual({ reason: "requestMismatch" });
        expect(status.verdict).toBeUndefined();
      } else {
        expect(status).toMatchObject({ state: "accepted", verdict: { auto: true } });
      }
    },
  );

  it("leaves a revision with skipped remarks as revised for the reviewer to look at", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const svc = service(sent);
    await svc.init();
    const { document } = await ingest(svc, "Alpha beta", { agentId: "writer" });
    const remark = await svc.createAnnotation({
      documentId: document.id,
      tool: "note",
      body: "Ton?",
      general: true,
    });
    await svc.incorporate({ documentId: document.id, accept: true });
    advance(1000);
    const read = await svc.readDocument(document.id);
    await svc.revise(
      {
        documentId: document.id,
        revisionId: read.currentRevision.id,
        reviewToken: read.reviewToken,
        text: "Alpha beta",
        appliedAnnotationIds: [],
        skipped: [{ annotationId: remark.id, reason: "unclear" }],
      },
      "writer",
    );
    expect(await svc.reviewStatus(document.id)).toMatchObject({ state: "revised", skipped: 1 });
    const changes = await svc.changes(document.id);
    expect(changes.blocks?.some((block) => block.kind === "change")).toBe(false);
  });
});

describe("archive in the cleanup script's layout", () => {
  it("appends to an existing day manifest, restores byte-identically and refuses a conflict", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const svc = service(sent);
    await svc.init();
    const { document } = await ingest(svc, "Text");
    const day = path.join(root, "archive", "2026-12-22");
    await fs.mkdir(path.join(day, "documents"), { recursive: true });
    const script = {
      archived: [
        {
          id: "doc_script",
          name: "x",
          createdAt: "c",
          reason: "verdict-accepted",
          archivedAt: "2026-12-22T09:00:00+00:00",
          record: { id: "doc_script" },
        },
      ],
    };
    await fs.writeFile(path.join(day, "manifest.json"), JSON.stringify(script, null, 2) + "\n");
    const before = await fs.readFile(path.join(root, "documents", document.id, "document.json"));
    await svc.archive({ documentIds: [document.id] });
    const manifest = JSON.parse(await fs.readFile(path.join(day, "manifest.json"), "utf8"));
    expect(manifest.archived.map((entry: { id: string }) => entry.id)).toEqual([
      "doc_script",
      document.id,
    ]);
    expect(manifest.archived[1]).toMatchObject({ reason: "owner-ui", record: { id: document.id } });
    expect((await fs.readdir(day)).some((name) => name.startsWith("index-before-"))).toBe(true);
    expect(await svc.listDocuments()).toHaveLength(0);
    expect((await svc.archived()).archived.map((entry) => entry.id)).toContain(document.id);
    await svc.restore({ documentId: document.id });
    expect(await fs.readFile(path.join(root, "documents", document.id, "document.json"))).toEqual(
      before,
    );
    const restored = JSON.parse(await fs.readFile(path.join(day, "manifest.json"), "utf8"));
    expect(restored.archived[1].restoredAt).toBeTruthy();
    await fs.mkdir(path.join(day, "documents", "doc_script"), { recursive: true });
    await fs.mkdir(path.join(root, "documents", "doc_script"), { recursive: true });
    await expect(restoreDocument(root, "doc_script", clock)).rejects.toThrow(/already/u);
  });

  it("archives accepted documents after the done period once the creator was told", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const svc = service(sent);
    await svc.init();
    const { document } = await ingest(svc, "Text");
    await svc.accept({ documentId: document.id });
    advance(23 * 3_600_000);
    expect(await svc.sweepArchive()).toEqual([]);
    advance(2 * 3_600_000);
    await svc.deliverFeedback();
    expect(await svc.sweepArchive()).toEqual([document.id]);
    // The same source with new content brings the document back as revised.
    const again = await ingest(svc, "Text, neue Fassung");
    expect(again.document.id).toBe(document.id);
    expect(await svc.reviewStatus(document.id)).toMatchObject({ state: "revised" });
  });

  it("waits for a held lock and gives up cleanly without changes", async () => {
    const { spawn } = await import("node:child_process");
    const holder = spawn("flock", [
      "-x",
      path.join(root, ".hygiene.lock"),
      "sh",
      "-c",
      "echo held; sleep 3",
    ]);
    await new Promise((resolve) => {
      holder.stdout.once("data", resolve);
    });
    const run = vi.fn(async () => "done");
    await expect(withHygieneLock(root, run, { timeoutSeconds: 1 })).rejects.toThrow(/busy/u);
    expect(run).not.toHaveBeenCalled();
    holder.kill();
    await expect(withHygieneLock(root, run, { timeoutSeconds: 5 })).resolves.toBe("done");
  });

  it("lists nothing when the store has no archive yet", async () => {
    expect(await listArchived(root)).toEqual([]);
    expect(await archiveDocuments(root, [{ id: "doc_none", reason: "x" }], clock)).toEqual({
      archived: [],
    });
  });
});

describe("findings of the #148 review", () => {
  it("marks remarks applied by write-back as done (P2-3)", async () => {
    const svc = service({ cards: [], wakes: [] });
    await svc.init();
    const { document } = await ingest(svc, "Alpha beta");
    const remark = await svc.createAnnotation({
      documentId: document.id,
      tool: "comment",
      body: "gross",
      quote: "beta",
      range: { start: 6, end: 10 },
      proposal: { replacement: "Beta" },
    });
    await svc.updateAnnotation({
      annotationId: remark.id,
      patch: { triage: "accepted", queued: true },
    });
    const revision = await svc.prepareRevision({ documentId: document.id });
    expect(revision.appliedAnnotationIds).toEqual([remark.id]);
    const [after] = await svc.listAnnotations(document.id);
    expect(after).toMatchObject({ resolution: "done" });
  });

  it("does not let a queued hidden mark swallow a new one at the same place (P2-5)", async () => {
    const svc = service({ cards: [], wakes: [] });
    await svc.init();
    const { document } = await ingest(svc, "Alpha beta");
    const input = {
      documentId: document.id,
      tool: "highlight",
      body: "",
      quote: "beta",
      range: { start: 6, end: 10 },
    };
    const first = await svc.createAnnotation(input);
    await svc.updateAnnotation({ annotationId: first.id, patch: { queued: true } });
    const second = await svc.createAnnotation(input);
    expect(second.id).not.toBe(first.id);
  });
});

describe("readable titles and technical attachments", () => {
  it("prefers the first heading, then the card title, then a cleaned file name", () => {
    expect(
      displayTitle({
        name: "x.md",
        format: "markdown",
        head: "---\ntitle: Mietvertrag\n---\n# Other",
      }),
    ).toBe("Mietvertrag");
    expect(displayTitle({ name: "x.md", format: "markdown", head: "\n## Antrag Q1\nText" })).toBe(
      "Antrag Q1",
    );
    expect(
      displayTitle({ name: "a1b2c3d4e5f6a7b8.pdf", format: "pdf", cardTitle: "Rechnung pruefen" }),
    ).toBe("Rechnung pruefen");
    expect(cleanFileName("01-Mietvertrag_final-1a29cfeddea5ee6a.docx")).toBe(
      "01 Mietvertrag final",
    );
  });

  it("lists a Workboard attachment of a card without a question as technical", async () => {
    const facts = new Map<string, CardFacts>([
      ["card-quiet", { status: "running", archived: false, asks: false, reviewRequests: [] }],
      [
        "card-ask",
        {
          status: "blocked",
          archived: false,
          asks: true,
          title: "Freigabe",
          ask: "Passt das so?",
          reviewRequests: [],
        },
      ],
    ]);
    const svc = service({ cards: [], wakes: [] }, { cards: async () => facts });
    await svc.init();
    await ingest(svc, "Log", { cardId: "card-quiet" }, "workboard-attachment:card-quiet:aaa");
    await ingest(svc, "Bitte lesen", { cardId: "card-ask" }, "workboard-attachment:card-ask:bbb");
    const rows = await svc.listDocuments();
    const quiet = rows.find((row) => row.context.cardId === "card-quiet");
    const ask = rows.find((row) => row.context.cardId === "card-ask");
    expect(quiet?.review.group).toBe("technical");
    expect(ask?.review.group).toBe("waiting");
    expect(ask?.context).toMatchObject({ ask: "Passt das so?", cardTitle: "Freigabe" });
    expect(ask?.context.cardLink).toBe("/workboard?p.cardId=card-ask");
  });

  it("keeps an OpenReview revision handed back as an attachment in its own document", async () => {
    const svc = service({ cards: [], wakes: [] });
    await svc.init();
    const { document } = await ingest(svc, "Alpha", { agentId: "writer", cardId: "card-x" });
    const remark = await svc.createAnnotation({
      documentId: document.id,
      tool: "note",
      body: "Zahl anfuegen",
      general: true,
    });
    const read = await svc.readDocument(document.id);
    await svc.revise(
      {
        documentId: document.id,
        revisionId: read.currentRevision.id,
        reviewToken: read.reviewToken,
        text: "Alpha 2",
        appliedAnnotationIds: [remark.id],
        skipped: [],
      },
      "writer",
    );
    const again = await ingest(
      svc,
      "Alpha 2",
      { cardId: "card-x" },
      "workboard-attachment:card-x:zzz",
    );
    expect(again.document.id).toBe(document.id);
    expect(await svc.listDocuments()).toHaveLength(1);
    // Routing stays with the original creator.
    expect((await svc.readDocument(document.id)).origin.agentId).toBe("writer");
    // The same bytes from an unrelated card stay a document of their own (review P1).
    const stranger = await ingest(
      svc,
      "Alpha 2",
      { cardId: "card-other" },
      "workboard-attachment:card-other:zzz",
    );
    expect(stranger.document.id).not.toBe(document.id);
    expect((await svc.readDocument(document.id)).origin.cardId).toBe("card-x");
  });

  it("keeps the list alive when a text prefix ends inside a character (review P1)", async () => {
    const svc = service({ cards: [], wakes: [] });
    await svc.init();
    await ingest(svc, "a".repeat(8191) + "\u00fc und mehr");
    const rows = await svc.listDocuments();
    expect(rows).toHaveLength(1);
  });

  it("drops a delivery whose decision was withdrawn before it was saved (review P1)", async () => {
    const sent: Sent = { cards: [], wakes: [] };
    const svc = service(sent);
    await svc.init();
    const { document } = await ingest(svc, "Text", {
      agentId: "main",
      sessionKey: "agent:main:main",
    });
    await svc.accept({ documentId: document.id });
    // Simulate a reopen written by another instance after the outbox claimed nothing yet.
    await svc.reopen({ documentId: document.id });
    clock = new Date(clock.getTime() + 61_000);
    await svc.deliverFeedback();
    expect(sent.wakes).toHaveLength(0);
  });
});

describe("Einarbeiten und abnehmen with remarks that ask for no change", () => {
  async function asked(svc: DocReviewService, text: string, reference = "chat:one") {
    await svc.init();
    const { document } = await ingest(svc, text, { agentId: "writer" }, reference);
    const change = await svc.createAnnotation({
      documentId: document.id,
      tool: "comment",
      body: "Beta gross",
      quote: "beta",
      range: { start: 6, end: 10 },
    });
    const agreement = await svc.createAnnotation({
      documentId: document.id,
      tool: "note",
      body: "Ja, das passt so.",
      general: true,
    });
    await svc.incorporate({ documentId: document.id, accept: true });
    const read = await svc.readDocument(document.id);
    const submit = (
      skipped: { annotationId: string; reason: string; noChange?: boolean }[],
      appliedAnnotationIds: string[],
    ) =>
      svc.revise(
        {
          documentId: document.id,
          revisionId: read.currentRevision.id,
          reviewToken: read.reviewToken,
          text: appliedAnnotationIds.length ? "Alpha Beta" : "Alpha beta",
          appliedAnnotationIds,
          skipped,
        },
        "writer",
      );
    return { document, change, agreement, submit };
  }

  it("accepts after an agreement was skipped with noChange and does not present it as applied", async () => {
    const svc = service({ cards: [], wakes: [] });
    const { document, change, agreement, submit } = await asked(svc, "Alpha beta");
    await expect(
      submit(
        [{ annotationId: agreement.id, reason: "agrees", noChange: "yes" as never }],
        [change.id],
      ),
    ).rejects.toThrow(/noChange/);
    await submit([{ annotationId: agreement.id, reason: "agrees", noChange: true }], [change.id]);
    expect(await svc.reviewStatus(document.id)).toMatchObject({
      state: "accepted",
      verdict: { auto: true },
    });
    const stored = (await svc.listAnnotations(document.id)).find((a) => a.id === agreement.id)!;
    expect(stored).toMatchObject({ resolution: "done", noChange: true });
    expect(stored.history.at(-1)).toMatchObject({ action: "resolved", note: "agrees" });
    const next = await svc.readDocument(document.id);
    expect(next.remarks).toEqual([]);
    const review = await svc.snapshot(document.id);
    const markdown = renderReviewMarkdown(review);
    expect(markdown).toMatch(/## Keine Aenderung gewuenscht\n\n- Ja, das passt so\. \(agrees\)/u);
    expect(markdown.split("## Uebernommene Aenderungen")[1]!.split("##")[0]).not.toContain(
      "Ja, das",
    );
    const feedback = buildFeedbackText({
      documentName: "a.md",
      decision: "accept",
      annotations: review.annotations,
    });
    expect(feedback).toContain("Uebernommen: 1 Vermerk(e)");
    expect(feedback).toContain("Keine Aenderung gewuenscht: 1\n- Ja, das passt so. (agrees)");
    const reopened = await svc.resolve({ annotationId: agreement.id, resolution: "open" });
    expect(reopened.noChange).toBeUndefined();
  });

  it("keeps a rejected change request open and tells the reviewer why it was not accepted", async () => {
    const svc = service({ cards: [], wakes: [] });
    const { document, change, agreement, submit } = await asked(svc, "Alpha beta");
    advance(1000);
    await submit(
      [
        { annotationId: change.id, reason: "conflicts with the style guide" },
        { annotationId: agreement.id, reason: "agrees", noChange: true },
      ],
      [],
    );
    const status = await svc.reviewStatus(document.id);
    expect(status).toMatchObject({
      state: "revised",
      skipped: 1,
      notAccepted: { reason: "skipped", count: 1, first: "conflicts with the style guide" },
    });
    const open = (await svc.listAnnotations(document.id)).filter((a) => a.resolution === "open");
    expect(open.map((a) => a.id)).toEqual([change.id]);
    advance(1000);
    await svc.createAnnotation({
      documentId: document.id,
      tool: "note",
      body: "Noch etwas",
      general: true,
    });
    expect(await svc.reviewStatus(document.id)).toMatchObject({
      state: "in-review",
      notAccepted: { reason: "skipped", count: 1 },
    });
    await svc.accept({ documentId: document.id });
    expect((await svc.reviewStatus(document.id)).notAccepted).toBeUndefined();
  });

  it("records a request that was reopened or expired before the agent answered", async () => {
    const svc = service({ cards: [], wakes: [] });
    const first = await asked(svc, "Alpha beta");
    advance(1000);
    await svc.reopen({ documentId: first.document.id });
    await first.submit([], [first.change.id, first.agreement.id]);
    expect(await svc.reviewStatus(first.document.id)).toMatchObject({
      notAccepted: { reason: "reopened" },
    });
    const second = service({ cards: [], wakes: [] });
    const late = await asked(second, "Alpha beta two", "chat:two");
    advance(7 * 3_600_000);
    await late.submit([], [late.change.id, late.agreement.id]);
    expect(await second.reviewStatus(late.document.id)).toMatchObject({
      state: "revised",
      notAccepted: { reason: "expired" },
    });
  });
});
