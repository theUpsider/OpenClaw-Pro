import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAnnotation, updateAnnotation } from "./domain/annotations.js";
import {
  contributesToRevision,
  isEmptyMarker,
  isOpen,
  isQueued,
  type Annotation,
} from "./domain/model.js";
import { registerDocReviewMethods } from "./rpc.js";
import { createDocReviewService, type DocReviewService } from "./service.js";
import { createDocReviewTools } from "./tools.js";

const CLOCK = () => new Date("2026-12-22T10:00:00.000Z");
const encoder = new TextEncoder();
const HUMAN = { by: "operator", origin: "human" as const, at: "2026-12-22T10:00:00.000Z" };

function remark(overrides: Partial<Parameters<typeof createAnnotation>[0]> = {}): Annotation {
  return createAnnotation({
    documentId: "doc_1",
    revisionId: "rev_1",
    tool: "comment",
    anchor: { kind: "text-quote", quote: "Vertrag", fileSha256: "x", range: { start: 4, end: 11 } },
    body: "Bitte praezisieren",
    author: "operator",
    origin: "human",
    via: "ui",
    offsetMs: 0,
    createdAt: "2026-12-22T09:00:00.000Z",
    ...overrides,
  });
}

describe("annotation edits (domain)", () => {
  it("accepts and rejects per the one-click truth table", () => {
    const agent = remark({ origin: "agent", via: "agent" });
    expect(agent.triage).toBe("pending");
    const accepted = updateAnnotation(agent, { triage: "accepted", queued: true }, HUMAN);
    expect(accepted.triage).toBe("accepted");
    expect(isQueued(accepted)).toBe(true);
    expect(contributesToRevision(accepted)).toBe(true);

    const human = remark();
    expect(human.triage).toBe("accepted");
    const queued = updateAnnotation(human, { queued: true }, HUMAN);
    expect(isQueued(queued)).toBe(true);

    const edited = { ...human, triage: "edited" as const };
    const queuedEdited = updateAnnotation(edited, { queued: true }, HUMAN);
    expect(queuedEdited.triage).toBe("edited");
    expect(isQueued(queuedEdited)).toBe(true);

    const rejected = updateAnnotation(agent, { triage: "rejected" }, HUMAN);
    expect(isOpen(rejected)).toBe(false);
    expect(contributesToRevision(rejected)).toBe(false);
  });

  it("returns the same record for a no-op patch and records changes once", () => {
    const base = remark();
    expect(updateAnnotation(base, {}, HUMAN)).toBe(base);
    expect(updateAnnotation(base, { body: base.body, tool: "comment" }, HUMAN)).toBe(base);
    const next = updateAnnotation(base, { body: "Neu", color: "yellow" }, HUMAN);
    expect(next.history).toHaveLength(base.history.length + 1);
    expect(next.history.at(-1)).toMatchObject({
      action: "updated",
      before: { body: "Bitte praezisieren", color: null },
      after: { body: "Neu", color: "yellow" },
    });
    expect(base.body).toBe("Bitte praezisieren");
  });

  it("deletes restorably and refuses other changes while deleted", () => {
    const base = remark();
    const deleted = updateAnnotation(base, { deleted: true }, HUMAN);
    expect(deleted.deletedAt).toBe(HUMAN.at);
    expect(contributesToRevision(deleted)).toBe(false);
    expect(isOpen(deleted)).toBe(false);
    expect(() => updateAnnotation(deleted, { body: "x" }, HUMAN)).toThrow(/restore it first/);
    const restored = updateAnnotation(deleted, { deleted: false }, HUMAN);
    expect(restored.deletedAt).toBeUndefined();
    expect(restored.history.map((entry) => entry.action)).toEqual([
      "created",
      "deleted",
      "restored",
    ]);
    expect(contributesToRevision(restored)).toBe(true);
  });

  it("refuses stale expectations, bad tools, colours and empty comment text", () => {
    const base = remark();
    expect(() =>
      updateAnnotation(base, { body: "x" }, { ...HUMAN, expect: { historyLength: 5 } }),
    ).toThrow(/changed meanwhile/);
    expect(() => updateAnnotation(base, { body: "  " }, HUMAN)).toThrow(/needs its remark/);
    expect(updateAnnotation(base, { tool: "highlight", body: "" }, HUMAN).tool).toBe("highlight");
  });

  it("tells an empty marker from a remark", () => {
    expect(isEmptyMarker(remark({ tool: "highlight", body: "" }))).toBe(true);
    expect(isEmptyMarker(remark({ tool: "highlight", body: "warum?" }))).toBe(false);
    expect(isEmptyMarker(remark())).toBe(false);
  });
});

describe("annotation edits (service and gateway)", () => {
  let dataDir: string;
  let service: DocReviewService;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-edit-"));
    service = createDocReviewService({ dataDir, defaultAuthor: "operator", now: CLOCK });
    await service.init();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  async function ingest(body = "Zeile eins\nDer Vertrag endet im Maerz.\n") {
    const { document, revision } = await service.ingestBytesIdempotent({
      name: "memo.md",
      reference: "card:memo",
      bytes: encoder.encode(body),
      origin: { agentId: "editor" },
    });
    return { documentId: document.id, revision };
  }

  async function storedAnnotations(documentId: string): Promise<Annotation[]> {
    const raw = await fs.readFile(
      path.join(dataDir, "documents", documentId, "snapshot.json"),
      "utf8",
    );
    return (JSON.parse(raw) as { annotations: Annotation[] }).annotations;
  }

  function gateway() {
    const methods = new Map<string, (input: unknown) => Promise<void>>();
    registerDocReviewMethods(
      {
        registerGatewayMethod: (name: string, handler: (input: unknown) => Promise<void>) =>
          methods.set(name, handler),
      } as never,
      () => service,
    );
    return async (method: string, params: Record<string, unknown>) => {
      let result: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
      await methods.get(method)!({
        params,
        client: undefined,
        respond: (ok: boolean, payload: unknown, error: { message?: string }) => {
          result = { ok, payload, error };
        },
      });
      return result!;
    };
  }

  it("never loses a remark: delete hides it everywhere, the store keeps it, restore brings it back", async () => {
    const { documentId } = await ingest();
    const mark = await service.createAnnotation({
      documentId,
      tool: "comment",
      quote: "Vertrag",
      range: { start: 15, end: 22 },
      body: "Laufzeit nennen",
    });
    const before = await service.readDocument(documentId);
    expect(before.remarks.map((entry) => entry.id)).toEqual([mark.id]);

    const deleted = await service.updateAnnotation({
      annotationId: mark.id,
      patch: { deleted: true },
      expect: { historyLength: mark.history.length },
    });
    const after = await service.readDocument(documentId);
    expect(after.remarks).toEqual([]);
    expect(after.reviewToken).not.toBe(before.reviewToken);
    expect(await service.listAnnotations(documentId)).toEqual([]);
    expect((await service.snapshot(documentId)).annotations).toEqual([]);
    expect((await service.status(documentId)).openAnnotations).toBe(0);
    const tools = createDocReviewTools(() => service);
    const triageTool = tools.find((tool) => tool.name === "docreview_triage")!;
    await expect(
      triageTool.execute("t", { annotationId: mark.id, state: "rejected" }),
    ).rejects.toThrow(/no annotation/);

    const stored = await storedAnnotations(documentId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: mark.id, body: "Laufzeit nennen" });
    expect(stored[0]?.deletedAt).toBeTruthy();

    const restored = await service.updateAnnotation({
      annotationId: mark.id,
      patch: { deleted: false },
      expect: { historyLength: deleted.history.length },
    });
    expect(restored.id).toBe(mark.id);
    expect((await service.readDocument(documentId)).remarks.map((entry) => entry.id)).toEqual([
      mark.id,
    ]);
    const events = (
      await fs.readFile(path.join(dataDir, "documents", documentId, "review-log.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(events).toContain("annotation.deleted");
    expect(events).toContain("annotation.restored");
  });

  it("keeps a one-click accepted remark for Einarbeiten and marks it done afterwards", async () => {
    const { documentId, revision } = await ingest();
    const keep = await service.createAnnotation({
      documentId,
      tool: "comment",
      quote: "Maerz",
      range: { start: 33, end: 38 },
      body: "April",
    });
    const gone = await service.createAnnotation({
      documentId,
      tool: "comment",
      quote: "Zeile",
      range: { start: 0, end: 5 },
      body: "Weg damit",
    });
    await service.updateAnnotation({ annotationId: keep.id, patch: { queued: true } });
    await service.updateAnnotation({ annotationId: gone.id, patch: { deleted: true } });
    const read = await service.readDocument(documentId);
    expect(read.remarks.map((entry) => entry.id)).toEqual([keep.id]);
    expect(read.remarks[0]?.queuedAt).toBeTruthy();

    // The deleted remark needs neither applying nor skipping.
    await service.revise(
      {
        documentId,
        revisionId: revision.id,
        reviewToken: read.reviewToken,
        text: "Zeile eins\nDer Vertrag endet im April.\n",
        appliedAnnotationIds: [keep.id],
        skipped: [],
      },
      "editor",
    );
    const [done] = await service.listAnnotations(documentId);
    expect(done?.id).toBe(keep.id);
    expect(done?.resolution).toBe("done");
    expect(isQueued(done!)).toBe(false);
    // Both records are still on disk.
    expect((await storedAnnotations(documentId)).map((entry) => entry.id).toSorted()).toEqual(
      [keep.id, gone.id].toSorted(),
    );
  });

  it("does not stack a congruent duplicate and refuses an empty selection", async () => {
    const { documentId } = await ingest();
    const input = {
      documentId,
      tool: "highlight",
      quote: "Vertrag",
      range: { start: 15, end: 22 },
      body: "",
    };
    const first = await service.createAnnotation(input);
    const second = await service.createAnnotation(input);
    expect(second.id).toBe(first.id);
    expect(await service.listAnnotations(documentId)).toHaveLength(1);
    await expect(
      service.createAnnotation({ ...input, quote: "   ", range: { start: 10, end: 13 } }),
    ).rejects.toThrow();
    // A deleted mark does not block a new one on the same passage.
    await service.updateAnnotation({ annotationId: first.id, patch: { deleted: true } });
    const third = await service.createAnnotation(input);
    expect(third.id).not.toBe(first.id);
  });

  it("applies a bulk change completely or not at all", async () => {
    const { documentId } = await ingest();
    const a = await service.createAnnotation({
      documentId,
      tool: "highlight",
      quote: "Zeile",
      range: { start: 0, end: 5 },
    });
    const b = await service.createAnnotation({
      documentId,
      tool: "highlight",
      quote: "Vertrag",
      range: { start: 15, end: 22 },
    });
    const call = gateway();
    const refused = await call("docreview.annotations.bulk", {
      documentId,
      changes: [
        { annotationId: a.id, patch: { deleted: true } },
        { annotationId: b.id, patch: { tool: "nonsense" } },
      ],
    });
    expect(refused.ok).toBe(false);
    expect(await service.listAnnotations(documentId)).toHaveLength(2);

    const ok = await call("docreview.annotations.bulk", {
      documentId,
      changes: [
        { annotationId: a.id, patch: { deleted: true }, expect: { historyLength: 1 } },
        { annotationId: b.id, patch: { deleted: true }, expect: { historyLength: 1 } },
      ],
    });
    expect(ok.ok).toBe(true);
    expect(await service.listAnnotations(documentId)).toEqual([]);
    expect(await storedAnnotations(documentId)).toHaveLength(2);

    const single = await call("docreview.annotations.update", {
      annotationId: a.id,
      patch: { deleted: false },
      expect: { historyLength: 2 },
    });
    expect(single.ok).toBe(true);
    expect((await service.listAnnotations(documentId)).map((entry) => entry.id)).toEqual([a.id]);
  });

  it("refuses speech into a deleted remark and still creates a spoken remark on its own", async () => {
    const { documentId } = await ingest();
    const spoken = (await service.dictate({
      documentId,
      segmentId: "seg-1",
      text: "Hier fehlt das Datum.",
      via: "dictation",
      quote: "Vertrag",
      range: { start: 15, end: 22 },
    })) as Annotation;
    expect(spoken.tool).toBe("comment");
    const replay = (await service.dictate({
      documentId,
      segmentId: "seg-1",
      text: "Hier fehlt das Datum.",
      via: "dictation",
      quote: "Vertrag",
      range: { start: 15, end: 22 },
    })) as Annotation;
    expect(replay.id).toBe(spoken.id);
    await service.updateAnnotation({ annotationId: spoken.id, patch: { deleted: true } });
    await expect(
      service.dictate({
        documentId,
        segmentId: "seg-2",
        text: "Noch etwas.",
        via: "dictation",
        annotationId: spoken.id,
      }),
    ).rejects.toThrow(/not in this review/);
  });

  it("loads a document stored before these fields existed, unchanged", async () => {
    const { documentId } = await ingest();
    const legacy = {
      id: "ann_legacy",
      documentId,
      revisionId: (await service.readDocument(documentId)).currentRevision.id,
      tool: "comment",
      anchor: {
        kind: "text-quote",
        quote: "Vertrag",
        fileSha256: "old",
        range: { start: 15, end: 22 },
      },
      body: "Alter Vermerk",
      origin: "human",
      author: "operator",
      createdAt: "2026-12-01T10:00:00.000Z",
      offsetMs: 0,
      via: "ui",
      triage: "accepted",
      resolution: "open",
      replies: [],
      history: [
        { at: "2026-12-01T10:00:00.000Z", by: "operator", origin: "human", action: "created" },
      ],
    };
    const file = path.join(dataDir, "documents", documentId, "snapshot.json");
    const snapshot = JSON.parse(await fs.readFile(file, "utf8")) as { annotations: unknown[] };
    snapshot.annotations = [legacy];
    await fs.writeFile(file, JSON.stringify(snapshot));
    expect(await service.listAnnotations(documentId)).toEqual([legacy]);
    expect((await service.readDocument(documentId)).remarks).toEqual([legacy]);
    expect((await service.snapshot(documentId)).annotations).toEqual([legacy]);
    // An edit on the legacy record keeps every original field.
    const next = await service.updateAnnotation({
      annotationId: "ann_legacy",
      patch: { queued: true },
    });
    expect(next).toMatchObject({ ...legacy, history: expect.any(Array) });
    expect(next.queuedAt).toBeTruthy();
  });
});
