import type {
  WorkboardCardDetailResult,
  WorkboardCardSummaryPage,
  WorkboardDecisionListResult,
} from "@openclaw/workboard-contract";
import { describe, expect, it } from "vitest";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import { createAtlasServiceAdapter } from "./test/atlas-service-adapter.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

const DECISION_OPTIONS = [
  { label: "SQLite", description: "One file.", recommended: true },
  { label: "Postgres", description: "Separate host.", recommended: true },
  { label: "JSON files" },
];

describe("workboard atlas service contract", () => {
  it("registers the compact reads under operator.read and writes under operator.write", () => {
    const { methods } = createAtlasServiceAdapter();
    for (const method of ["overview", "decisions", "detail"]) {
      expect(methods.get(`workboard.cards.${method}`)?.opts?.scope).toBe("operator.read");
    }
    for (const method of ["comment", "move"]) {
      expect(methods.get(`workboard.cards.${method}`)?.opts?.scope).toBe("operator.write");
    }
  });

  it("serves a bounded compact overview with cursor, labels and assignment but no details", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    const created = [];
    for (let index = 0; index < 5; index += 1) {
      created.push(
        await store.create({
          title: `Card ${index}`,
          boardId: "ops",
          status: "todo",
          labels: ["alpha"],
          agentId: "main",
          notes: `detail-only findme ${index}`,
        }),
      );
    }
    await store.addComment(created[0]!.id, { body: "long comment ".repeat(100) });

    const first = await invoke("cards.overview", { limit: 2 });
    expect(first.ok).toBe(true);
    const page = first.data as WorkboardCardSummaryPage;
    expect(page.cards.map((card) => card.title)).toEqual(["Card 0", "Card 1"]);
    expect(page.total).toBe(5);
    expect(page.nextCursor).toEqual({
      position: created[1]!.position,
      createdAt: created[1]!.createdAt,
      id: created[1]!.id,
    });
    expect(page.cards[0]).toMatchObject({
      boardId: "ops",
      agentId: "main",
      labels: ["alpha"],
      status: "todo",
      archived: false,
      decision: false,
    });
    expect(page.cards[0]).not.toHaveProperty("notes");
    expect(page.cards[0]).not.toHaveProperty("metadata");
    expect(page.cards[0]).not.toHaveProperty("events");

    const seen = new Set(page.cards.map((card) => card.id));
    let after = page.nextCursor;
    while (after) {
      const next = await invoke("cards.overview", { limit: 2, after });
      expect(next.ok).toBe(true);
      const nextPage = next.data as WorkboardCardSummaryPage;
      for (const card of nextPage.cards) {
        expect(seen.has(card.id)).toBe(false);
        seen.add(card.id);
      }
      after = nextPage.nextCursor;
    }
    expect(seen.size).toBe(5);

    const search = await invoke("cards.overview", { q: "Card 3" });
    expect((search.data as WorkboardCardSummaryPage).cards.map((card) => card.title)).toEqual([
      "Card 3",
    ]);
    // Search is title-only; notes stay detail data.
    expect((await invoke("cards.overview", { q: "findme" })).data).toMatchObject({
      cards: [],
      total: 0,
    });
    const boardFiltered = await invoke("cards.overview", { boardId: "other" });
    expect((boardFiltered.data as WorkboardCardSummaryPage).total).toBe(0);

    expect((await invoke("cards.overview", { limit: 201 })).ok).toBe(false);
    expect((await invoke("cards.overview", { limit: 0 })).ok).toBe(false);
  });

  it("matches literal title substrings including wildcard characters before pagination", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    for (const title of ["AxB", "A long B", "A_B", "A%B", "A!B"]) {
      await store.create({ title });
    }
    for (const symbol of ["_", "%", "!"]) {
      const result = await invoke("cards.overview", { q: `a${symbol}b`, limit: 1 });
      expect(result.ok).toBe(true);
      expect(result.data).toMatchObject({ cards: [{ title: `A${symbol}B` }], total: 1 });
    }
  });

  it("returns open decisions prioritized, independent of page position and excluding archived/review", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    for (let index = 0; index < 30; index += 1) {
      await store.create({ title: `Filler ${index}`, status: "todo", priority: "low" });
    }
    const structured = await store.create({
      title: "Later structured decision",
      boardId: "ops",
      status: "blocked",
      priority: "normal",
      labels: ["decision"],
      decisionOptions: DECISION_OPTIONS,
    });
    const markdown = await store.create({
      title: "Urgent markdown decision",
      boardId: "ops",
      status: "blocked",
      priority: "urgent",
      labels: ["Decision"],
      notes: "Pick one:\n- [ ] Alpha\n- [ ] Beta\n",
    });
    const archived = await store.create({
      title: "Archived decision",
      status: "blocked",
      labels: ["decision"],
      decisionOptions: DECISION_OPTIONS,
    });
    await store.archive(archived.id, true);
    await store.create({
      title: "Review is not an offer",
      status: "review",
      labels: ["decision"],
      decisionOptions: DECISION_OPTIONS,
    });

    const result = await invoke("cards.decisions", {});
    expect(result.ok).toBe(true);
    const data = result.data as WorkboardDecisionListResult;
    expect(data.cards.map((card) => card.title)).toEqual([
      "Urgent markdown decision",
      "Later structured decision",
    ]);
    expect(data.cards.map((card) => card.id)).toEqual([markdown.id, structured.id]);
    expect(data.total).toBe(2);
    expect(data.truncated).toBe(false);
    expect(data.cards[0]?.choices).toEqual({
      structured: false,
      options: [{ label: "Alpha" }, { label: "Beta" }],
    });
    expect(data.cards[1]?.choices).toEqual({
      structured: true,
      options: [
        { label: "SQLite", description: "One file.", recommended: true },
        { label: "Postgres", description: "Separate host." },
        { label: "JSON files" },
      ],
    });

    const limited = await invoke("cards.decisions", { limit: 1 });
    expect((limited.data as WorkboardDecisionListResult).cards.map((card) => card.id)).toEqual([
      markdown.id,
    ]);
    expect((limited.data as WorkboardDecisionListResult).truncated).toBe(true);
    expect((await invoke("cards.decisions", { limit: 101 })).ok).toBe(false);
  });

  it("serves one bounded card detail with relations, choices and the current revision but no claim token", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    const related = await store.create({ title: "Related card" });
    const target = await store.create({
      title: "Choose a store",
      boardId: "ops",
      status: "blocked",
      labels: ["decision", "backend"],
      agentId: "main",
      notes: "Context for the decision.",
      decisionOptions: DECISION_OPTIONS,
    });
    await store.addLink(target.id, {
      type: "relates_to",
      targetCardId: related.id,
      title: "Related",
    });
    await store.addLink(target.id, { type: "blocks", targetCardId: related.id });
    const targetBeforeDetail = await store.get(target.id);
    const claimed = await store.create({ title: "Claimed card" });
    const claim = await store.claim(claimed.id, { ownerId: "worker-a" });

    const detail = await invoke("cards.detail", { id: target.id });
    expect(detail.ok).toBe(true);
    const card = (detail.data as WorkboardCardDetailResult).card;
    expect(card).toMatchObject({
      id: target.id,
      title: "Choose a store",
      boardId: "ops",
      agentId: "main",
      labels: ["decision", "backend"],
      status: "blocked",
      archived: false,
      decision: true,
      claimed: false,
      notes: "Context for the decision.",
      updatedAt: targetBeforeDetail!.updatedAt,
    });
    expect(card.links).toEqual([
      { type: "relates_to", targetCardId: related.id, title: "Related" },
      { type: "blocks", targetCardId: related.id },
    ]);
    expect(card.linksTruncated).toBe(false);
    expect(card.choices).toEqual({
      structured: true,
      options: [
        { label: "SQLite", description: "One file.", recommended: true },
        { label: "Postgres", description: "Separate host." },
        { label: "JSON files" },
      ],
    });
    expect(card).not.toHaveProperty("metadata");
    expect(card).not.toHaveProperty("events");
    expect(card).not.toHaveProperty("execution");
    expect(card).not.toHaveProperty("claim");

    const claimedDetail = await invoke("cards.detail", { id: claimed.id });
    expect(claimedDetail.ok).toBe(true);
    expect((claimedDetail.data as WorkboardCardDetailResult).card.claimed).toBe(true);
    expect(JSON.stringify(claimedDetail.data)).not.toContain(claim.token);
    await expect(
      store.move(claimed.id, "review", undefined, { ownerId: "worker-b" }),
    ).rejects.toThrow("card is claimed by worker-a");

    const missing = await invoke("cards.detail", { id: "does-not-exist" });
    expect(missing.ok).toBe(false);
  });

  it("rejects a decision comment that the final metadata trim cannot retain", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    const card = await store.create({
      title: "Full card",
      status: "blocked",
      labels: ["decision"],
    });
    const createdAt = 1700000000000;
    const full = await store.update(card.id, {
      metadata: {
        review: {
          id: "review",
          cardId: card.id,
          documents: [{ ref: "doc", label: "Draft", sourceHash: "hash" }],
          annotations: Array.from({ length: 4 }, (_, index) => ({
            id: "a-" + index,
            documentRef: "doc",
            anchor: { kind: "pdf-rect", page: 1, rect: [0, 0, 10, 10] },
            body: "z".repeat(1810),
            author: "operator",
            createdAt,
          })),
        },
        reviewRequests: Array.from({ length: 20 }, (_, index) => ({
          id: "r-" + index,
          documentId: "doc-" + index,
          label: "x".repeat(177),
          link: "/r/" + index,
          reason: "y".repeat(500),
          createdAt,
          status: "open",
        })),
      },
    });
    const before = await store.get(card.id);
    const result = await invoke("cards.comment", {
      id: card.id,
      expectedUpdatedAt: full.updatedAt,
      body: "Decision: " + "界".repeat(400),
    });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("metadata budget");
    expect(await store.get(card.id)).toEqual(before);
  });

  it("records a decision only through the regular comment and conditional ready move, including conflicts and partial effects", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    const card = await store.create({
      title: "Decide me",
      status: "blocked",
      labels: ["decision", "backend"],
      decisionOptions: DECISION_OPTIONS,
    });

    // Stale revision refuses the comment before anything is written.
    const staleComment = await invoke("cards.comment", {
      id: card.id,
      body: "Entscheidung: SQLite",
      expectedUpdatedAt: card.updatedAt - 1,
    });
    expect(staleComment.ok).toBe(false);
    expect(staleComment.error?.code).toBe("workboard_conflict");
    expect((await store.get(card.id))?.metadata?.comments ?? []).toHaveLength(0);

    // Comment pinned to the rendered revision, then move pinned to the comment revision.
    const commented = await invoke("cards.comment", {
      id: card.id,
      body: "Entscheidung: SQLite",
      expectedUpdatedAt: card.updatedAt,
    });
    expect(commented.ok).toBe(true);
    const afterComment = (commented.data as { card: { updatedAt: number } }).card;
    expect(afterComment.updatedAt).toBeGreaterThan(card.updatedAt);

    const moved = await invoke("cards.move", {
      id: card.id,
      status: "ready",
      position: 1000,
      expectedUpdatedAt: afterComment.updatedAt,
      labelsRemove: ["decision"],
    });
    expect(moved.ok).toBe(true);
    expect((moved.data as { card: { status: string; labels: string[] } }).card).toMatchObject({
      status: "ready",
      labels: ["backend"],
    });
    expect((await store.get(card.id))?.metadata?.comments?.map((entry) => entry.body)).toEqual([
      "Entscheidung: SQLite",
    ]);
    expect((await invoke("cards.decisions", {})).data).toMatchObject({ total: 0 });

    // Partial effect: the comment stands, a concurrent edit wins, the move refuses and
    // the card remains an open decision. The failure is visible, never a silent success.
    const partialCard = await store.create({
      title: "Partial decision",
      status: "blocked",
      labels: ["decision"],
      decisionOptions: DECISION_OPTIONS,
    });
    const partialComment = await invoke("cards.comment", {
      id: partialCard.id,
      body: "Entscheidung: Postgres",
      expectedUpdatedAt: partialCard.updatedAt,
    });
    expect(partialComment.ok).toBe(true);
    const partialRevision = (partialComment.data as { card: { updatedAt: number } }).card.updatedAt;
    await store.update(partialCard.id, { title: "Edited meanwhile" });
    const refusedMove = await invoke("cards.move", {
      id: partialCard.id,
      status: "ready",
      position: 1000,
      expectedUpdatedAt: partialRevision,
      labelsRemove: ["decision"],
    });
    expect(refusedMove.ok).toBe(false);
    expect(refusedMove.error?.code).toBe("workboard_conflict");
    const afterPartial = await store.get(partialCard.id);
    expect(afterPartial).toMatchObject({ title: "Edited meanwhile", status: "blocked" });
    expect(afterPartial?.labels).toContain("decision");
    expect(afterPartial?.metadata?.comments?.map((entry) => entry.body)).toEqual([
      "Entscheidung: Postgres",
    ]);
    expect((await invoke("cards.decisions", {})).data).toMatchObject({
      total: 1,
      cards: [expect.objectContaining({ id: partialCard.id })],
    });
  });

  it("refuses a queued comment when authority is lost after the card read but before commit", async () => {
    let current = true;
    const store = createWorkboardSqliteTestStore({
      beforeCardWrite: (_, value) => {
        if (value.card.metadata?.comments?.length) {
          current = false;
        }
      },
    });
    const { api, invoke } = createGatewayMethodCapture();
    registerWorkboardGatewayMethods({ api, store, openReview: { enabled: () => false } });
    const card = await store.create({ title: "Pending comment" });
    const respond = await invoke(
      "workboard.cards.comment",
      { id: card.id, body: "Not authorized", expectedUpdatedAt: card.updatedAt },
      () => {
        if (!current) {
          throw new Error("Write authority expired");
        }
      },
    );
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("Write authority expired") }),
    );
    expect(await store.get(card.id)).toEqual(card);
  });

  it("allows closing archived work without permitting it to reopen", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    const card = await store.create({ title: "Archived work", status: "ready" });
    const archived = await store.archive(card.id, true);
    const closed = await invoke("cards.move", {
      id: card.id,
      status: "done",
      expectedUpdatedAt: archived.updatedAt,
    });
    expect(closed.ok).toBe(true);
    const done = await store.get(card.id);
    expect(done).toMatchObject({
      status: "done",
      metadata: { archivedAt: archived.metadata?.archivedAt },
    });
    const reopened = await invoke("cards.move", {
      id: card.id,
      status: "todo",
      expectedUpdatedAt: done!.updatedAt,
    });
    expect(reopened.ok).toBe(false);
    expect(reopened.error?.message).toContain("card is archived");
    expect(await store.get(card.id)).toEqual(done);
  });

  it("keeps parallel clicks single-shot via revision conflicts and refuses moves on archived cards", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    const card = await store.create({
      title: "Double click",
      status: "blocked",
      labels: ["decision"],
      decisionOptions: DECISION_OPTIONS,
    });
    const [firstComment, secondComment] = await Promise.all([
      invoke("cards.comment", {
        id: card.id,
        body: "Entscheidung: SQLite",
        expectedUpdatedAt: card.updatedAt,
      }),
      invoke("cards.comment", {
        id: card.id,
        body: "Entscheidung: SQLite",
        expectedUpdatedAt: card.updatedAt,
      }),
    ]);
    expect([firstComment.ok, secondComment.ok].toSorted((a, b) => Number(a) - Number(b))).toEqual([
      false,
      true,
    ]);
    const conflict = firstComment.ok ? secondComment : firstComment;
    expect(conflict.error?.code).toBe("workboard_conflict");
    const afterComment = await store.get(card.id);
    expect(afterComment?.metadata?.comments?.map((entry) => entry.body)).toEqual([
      "Entscheidung: SQLite",
    ]);

    const moveParams = {
      id: card.id,
      status: "ready",
      position: 1000,
      expectedUpdatedAt: afterComment!.updatedAt,
      labelsRemove: ["decision"],
    };
    const [firstMove, secondMove] = await Promise.all([
      invoke("cards.move", moveParams),
      invoke("cards.move", moveParams),
    ]);
    expect([firstMove.ok, secondMove.ok].toSorted((a, b) => Number(a) - Number(b))).toEqual([
      false,
      true,
    ]);
    const afterMove = await store.get(card.id);
    expect(afterMove).toMatchObject({ status: "ready" });
    expect(afterMove?.labels).not.toContain("decision");

    const archived = await store.create({
      title: "Archived card",
      status: "blocked",
      labels: ["decision"],
      decisionOptions: DECISION_OPTIONS,
    });
    await store.archive(archived.id, true);
    const archivedNow = await store.get(archived.id);
    const archivedMove = await invoke("cards.move", {
      id: archived.id,
      status: "ready",
      position: 1000,
      expectedUpdatedAt: archivedNow!.updatedAt,
      labelsRemove: ["decision"],
    });
    expect(archivedMove.ok).toBe(false);
    expect(archivedMove.error?.message).toContain("card is archived");
    expect(await store.get(archived.id)).toMatchObject({
      status: "blocked",
      metadata: expect.objectContaining({ archivedAt: expect.any(Number) }),
    });
  });

  it("preserves notice semantics and serves question, last proof and artifact count through overview and detail", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    const decision = await store.create({
      title: "Decision with incident",
      boardId: "ops",
      status: "blocked",
      labels: ["decision"],
      ask: "Welche Variante?",
      askKind: "input",
      decisionOptions: DECISION_OPTIONS,
    });
    await store.addProof(decision.id, { status: "passed", label: "Erster Lauf" });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
    await store.addArtifact(decision.id, {
      label: "Bericht",
      path: "/secret/artifacts/report.pdf",
    });
    await store.addArtifact(decision.id, {
      label: "Protokoll",
      url: "https://example.test/artifact",
    });
    await store.addAttachment(decision.id, {
      fileName: "anlage.txt",
      contentBase64: Buffer.from("synthetic attachment").toString("base64"),
    });
    const proofCard = await store.addProof(decision.id, {
      status: "failed",
      label: "Letzte Prüfung",
      command: "/secret/bin/check --token TOKEN",
      note: "RAW_PROTOCOL_SHOULD_NOT_LEAK",
    });
    const lastProof = proofCard.metadata?.proof?.at(-1);
    expect(lastProof?.label).toBe("Letzte Prüfung");

    const inputCard = await store.create({
      title: "Open question",
      status: "blocked",
      ask: "Welche Umgebung?",
      askKind: "input",
    });
    const externalCard = await store.create({
      title: "External wait",
      status: "todo",
      ask: "Wartet auf Dritte",
      askKind: "external",
    });
    const incidentCard = await store.create({ title: "Failed proof", status: "review" });
    await store.addProof(incidentCard.id, { status: "failed", label: "CI" });
    const reviewCard = await store.create({ title: "Plain review", status: "review" });
    const blockedCard = await store.create({ title: "Plain blocked", status: "blocked" });
    const archivedDecision = await store.create({
      title: "Archived decision",
      status: "blocked",
      labels: ["decision"],
      decisionOptions: DECISION_OPTIONS,
    });
    await store.archive(archivedDecision.id, true);
    const doneCard = await store.create({ title: "Done with failed proof", status: "done" });
    await store.addProof(doneCard.id, { status: "failed", label: "Später Lauf" });

    const overview = await invoke("cards.overview", { limit: 50 });
    expect(overview.ok).toBe(true);
    const page = overview.data as WorkboardCardSummaryPage;
    const byId = new Map(page.cards.map((card) => [card.id, card]));
    expect(byId.get(decision.id)).toMatchObject({
      notice: "decision",
      askKind: "input",
      lastProofStatus: "failed",
      links: [],
      linksTruncated: false,
    });
    expect(byId.get(decision.id)).not.toHaveProperty("ask");
    expect(byId.get(inputCard.id)?.notice).toBe("input");
    expect(byId.get(externalCard.id)?.notice).toBe("external");
    expect(byId.get(incidentCard.id)).toMatchObject({
      notice: "incident",
      lastProofStatus: "failed",
    });
    expect(byId.get(reviewCard.id)?.notice).toBe("review");
    expect(byId.get(blockedCard.id)?.notice).toBe("blocked");
    expect(byId.get(archivedDecision.id)).not.toHaveProperty("notice");
    expect(byId.get(doneCard.id)).toMatchObject({ lastProofStatus: "failed" });
    expect(byId.get(doneCard.id)).not.toHaveProperty("notice");

    const detailResult = await invoke("cards.detail", { id: decision.id });
    expect(detailResult.ok).toBe(true);
    const detail = (detailResult.data as WorkboardCardDetailResult).card;
    expect(detail).toMatchObject({
      ask: "Welche Variante?",
      askKind: "input",
      notice: "decision",
      lastProofStatus: "failed",
      lastProof: {
        status: "failed",
        createdAt: lastProof?.createdAt,
        label: "Letzte Prüfung",
      },
      artifactCount: 3,
    });
    const serializedDetail = JSON.stringify(detail);
    expect(serializedDetail).not.toContain("/secret/artifacts/report.pdf");
    expect(serializedDetail).not.toContain("https://example.test/artifact");
    expect(serializedDetail).not.toContain("/secret/bin/check");
    expect(serializedDetail).not.toContain("TOKEN");
    expect(serializedDetail).not.toContain("RAW_PROTOCOL_SHOULD_NOT_LEAK");

    const questionDetail = await invoke("cards.detail", { id: inputCard.id });
    expect((questionDetail.data as WorkboardCardDetailResult).card).toMatchObject({
      ask: "Welche Umgebung?",
      askKind: "input",
      notice: "input",
      artifactCount: 0,
    });
    expect((questionDetail.data as WorkboardCardDetailResult).card).not.toHaveProperty("lastProof");

    const decisions = await invoke("cards.decisions", {});
    const offers = (decisions.data as WorkboardDecisionListResult).cards;
    expect(offers.find((card) => card.id === decision.id)).toMatchObject({
      notice: "decision",
      askKind: "input",
      lastProofStatus: "failed",
    });
  });

  it("returns bounded card-target relations in overview with per-row truncation and keeps full detail links", async () => {
    const { store, invoke } = createAtlasServiceAdapter();
    const target = await store.create({ title: "Relation target" });
    const hub = await store.create({ title: "Relation hub", boardId: "ops" });
    for (let index = 0; index < 10; index += 1) {
      await store.addLink(hub.id, {
        type: "relates_to",
        targetCardId: target.id,
        title: `Link ${index}`,
      });
    }
    await store.addLink(hub.id, {
      type: "relates_to",
      url: "https://example.test/url-only",
    });
    const child = await store.create({
      title: "Created from hub",
      createdByCardId: hub.id,
    });

    const overview = await invoke("cards.overview", { limit: 50 });
    expect(overview.ok).toBe(true);
    const page = overview.data as WorkboardCardSummaryPage;
    const hubOverview = page.cards.find((card) => card.id === hub.id);
    expect(hubOverview).toMatchObject({
      boardId: "ops",
      linksTruncated: true,
    });
    expect(hubOverview?.links).toHaveLength(8);
    expect(hubOverview?.links[0]).toEqual({
      type: "relates_to",
      targetCardId: target.id,
    });
    for (const link of hubOverview?.links ?? []) {
      expect(Object.keys(link).toSorted()).toEqual(["targetCardId", "type"]);
    }
    expect(page.cards.find((card) => card.id === target.id)).toMatchObject({
      links: [],
      linksTruncated: false,
    });
    expect(page.cards.find((card) => card.id === child.id)?.createdByCardId).toBe(hub.id);

    const detailResult = await invoke("cards.detail", { id: hub.id });
    expect(detailResult.ok).toBe(true);
    const detail = (detailResult.data as WorkboardCardDetailResult).card;
    expect(detail.links).toHaveLength(11);
    expect(detail.linksTruncated).toBe(false);
    expect(detail.links[0]).toEqual({
      type: "relates_to",
      targetCardId: target.id,
      title: "Link 0",
    });
    expect(detail.links.at(-1)).toEqual({
      type: "relates_to",
    });
  });
});
