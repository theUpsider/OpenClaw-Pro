// OpenReview -> Workboard: one reviewer result booked on its card, exactly once per delivery.
import { describe, expect } from "vitest";
import {
  applyOpenReviewFeedback,
  openReviewFeedbackCommentId,
  readOpenReviewCardContexts,
  readOpenReviewFeedbackInput,
} from "./openreview-feedback.js";
import { sqliteOnly as test } from "./test/sqlite-only.js";
import { createWorkboardSqliteTestHarness } from "./test/sqlite-store.js";

async function cardWithRequest(status: "blocked" | "running" = "blocked") {
  const harness = createWorkboardSqliteTestHarness();
  const created = await harness.store.create({ title: "Brief pruefen", boardId: "alpha" });
  await harness.store.upsertReviewRequest(created.id, { documentId: "doc_1", label: "brief.md" });
  if (status === "blocked") {
    await harness.store.block(created.id, { reason: "waits for review" });
  } else {
    await harness.store.move(created.id, "running", undefined);
  }
  return { store: harness.store, cardId: created.id };
}

const BYTES = Buffer.from("Neue Fassung\n").toString("base64");

describe("OpenReview feedback on a Workboard card", () => {
  test("books comment, attachment and request once and moves a card waiting only on review to ready", async () => {
    const { store, cardId } = await cardWithRequest("blocked");
    const input = readOpenReviewFeedbackInput({
      cardId,
      documentId: "doc_1",
      deliveryId: "abc123",
      outcome: "accepted",
      body: "OpenReview: „Brief“ abgenommen.",
      attachment: { fileName: "brief.md", contentBase64: BYTES },
      link: "/openreview?p.documentId=doc_1",
    });
    const first = await applyOpenReviewFeedback(store, input);
    expect(first).toMatchObject({
      comment: "created",
      attachment: "created",
      reviewRequest: "done",
      moved: { from: "blocked", to: "ready" },
      status: "ready",
    });
    const again = await applyOpenReviewFeedback(store, input);
    expect(again).toMatchObject({
      comment: "existing",
      attachment: "existing",
      reviewRequest: "unchanged",
    });
    expect(again.moved).toBeUndefined();
    const card = await store.get(cardId);
    expect(
      card?.metadata?.comments?.filter(
        (entry) => entry.id === openReviewFeedbackCommentId("abc123"),
      ),
    ).toHaveLength(1);
    expect(card?.metadata?.attachments).toHaveLength(1);
    // The attached version belongs to the reviewed document: no second review entry.
    expect(card?.metadata?.attachments?.[0]?.review).toMatchObject({
      state: "ingested",
      documentId: "doc_1",
    });
    expect(card?.metadata?.reviewRequests?.[0]?.status).toBe("done");
    expect(card?.status).not.toBe("done");
  });

  test("never moves a card that is not blocked, nor a decision card, and reopens the request", async () => {
    const { store, cardId } = await cardWithRequest("running");
    const accepted = await applyOpenReviewFeedback(
      store,
      readOpenReviewFeedbackInput({
        cardId,
        documentId: "doc_1",
        deliveryId: "d1",
        outcome: "accepted",
        body: "ok",
      }),
    );
    expect(accepted.moved).toBeUndefined();
    expect(accepted.status).toBe("running");
    const reopened = await applyOpenReviewFeedback(
      store,
      readOpenReviewFeedbackInput({
        cardId,
        documentId: "doc_1",
        deliveryId: "d2",
        outcome: "reopened",
        body: "wieder offen",
      }),
    );
    expect(reopened.reviewRequest).toBe("open");
  });

  test("tells a technical attachment from a question to the operator", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const quiet = await harness.store.create({ title: "Log", boardId: "alpha" });
    const asking = await harness.store.create({
      title: "Freigabe",
      boardId: "alpha",
      labels: ["decision"],
    });
    const { cards } = await readOpenReviewCardContexts(harness.store, {
      cardIds: [quiet.id, asking.id, "missing"],
    });
    expect(cards[quiet.id]).toMatchObject({ asks: false, title: "Log" });
    expect(cards[asking.id]).toMatchObject({ asks: true });
    expect(cards.missing).toBeUndefined();
  });

  test("leaves a blocked card without a request for this document blocked", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Other question", boardId: "alpha" });
    await harness.store.block(created.id, { reason: "waits for an answer" });
    const result = await applyOpenReviewFeedback(
      harness.store,
      readOpenReviewFeedbackInput({
        cardId: created.id,
        documentId: "doc_unrelated",
        deliveryId: "d9",
        outcome: "accepted",
        body: "ok",
      }),
    );
    expect(result.reviewRequest).toBe("none");
    expect(result.moved).toBeUndefined();
    expect(result.status).toBe("blocked");
  });

  test("refuses an unknown outcome or a delivery id that is not a plain token", () => {
    expect(() =>
      readOpenReviewFeedbackInput({
        cardId: "c",
        documentId: "d",
        deliveryId: "x",
        outcome: "done",
        body: "b",
      }),
    ).toThrow(/outcome/u);
    expect(() =>
      readOpenReviewFeedbackInput({
        cardId: "c",
        documentId: "d",
        deliveryId: "../x",
        outcome: "accepted",
        body: "b",
      }),
    ).toThrow(/plain token/u);
  });
});
