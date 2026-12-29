import { expect, vi } from "vitest";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import { sqliteOnly as test } from "./test/sqlite-only.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

const link = "https://example.test/openreview?p.documentId=doc-1";

async function setup(store = createWorkboardSqliteTestStore()) {
  const { api, invoke } = createGatewayMethodCapture();
  const request = vi.fn<() => Promise<unknown>>();
  Object.assign(api.runtime, { gateway: { request } });
  registerWorkboardGatewayMethods({ api, store });
  const { id, updatedAt } = await store.create({
    title: "Decide",
    status: "blocked",
    labels: ["decision"],
  });
  const comment = async (body: string, guard?: () => void) => {
    const respond = await invoke(
      "workboard.cards.comment",
      { id, body, expectedUpdatedAt: updatedAt },
      guard,
    );
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ card: expect.anything() }),
    );
    return respond.mock.calls[0]![1].card.updatedAt as number;
  };
  const move = (expectedUpdatedAt: number) =>
    invoke("workboard.cards.move", {
      id,
      expectedUpdatedAt,
      status: "ready",
      labelsRemove: ["decision"],
    });
  return { store, id, request, comment, move };
}

test("pins the ready move to the revision written by the comment's own review request", async () => {
  const { store, id, comment, move } = await setup();
  const revision = await comment(`Decision: ${link}`);
  const linked = await store.get(id);
  expect(linked?.metadata?.reviewRequests).toMatchObject([{ documentId: "doc-1" }]);
  expect(revision).toBe(linked?.updatedAt);
  expect(await move(revision)).toHaveBeenCalledWith(true, {
    card: expect.objectContaining({ status: "ready" }),
  });
});

test("chains URL and path writes while keeping a failed ingest best effort", async () => {
  const { store, id, request, comment, move } = await setup();
  request.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce({
    document: { id: "doc-2" },
    revision: { id: "rev-2" },
    link: "/openreview?p.documentId=doc-2",
  });
  const revision = await comment(`Decision: ${link}\n/missing.md\n/second.md`);
  const linked = await store.get(id);
  expect(request).toHaveBeenCalledTimes(2);
  expect(linked?.metadata?.reviewRequests?.map((entry) => entry.documentId).toSorted()).toEqual([
    "doc-1",
    "doc-2",
  ]);
  expect(revision).toBe(linked?.updatedAt);
  expect(await move(revision)).toHaveBeenCalledWith(true, expect.anything());
});

test("never adopts an intervening edit between two automatic review requests", async () => {
  const { store, id, request, comment, move } = await setup();
  let beforeEdit: number | undefined;
  request.mockImplementationOnce(async () => {
    beforeEdit = (await store.get(id))?.updatedAt;
    await store.addComment(id, { body: "Another operator" });
  });
  const revision = await comment(`Decision: ${link.replace("doc-1", "doc_first")}\n${link}`);
  expect(revision).toBe(beforeEdit);
  expect(await move(revision)).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({ code: "workboard_conflict" }),
  );
  const current = await store.get(id);
  expect(current?.status).toBe("blocked");
  expect(current?.metadata?.comments?.at(-1)?.body).toBe("Another operator");
  expect(current?.metadata?.reviewRequests).toMatchObject([{ documentId: "doc_first" }]);
});

test("checks commit authority again for the automatic review write", async () => {
  let current = true;
  const store = createWorkboardSqliteTestStore({
    beforeCardWrite: (_, value) => {
      if (value.card.metadata?.reviewRequests?.length) {
        current = false;
      }
    },
  });
  const { id, comment } = await setup(store);
  const revision = await comment(`Decision: ${link}`, () => {
    if (!current) {
      throw new Error("Write authority expired");
    }
  });
  expect(current).toBe(false);
  const persisted = await store.get(id);
  expect(persisted?.metadata?.comments).toHaveLength(1);
  expect(persisted?.metadata?.reviewRequests ?? []).toHaveLength(0);
  expect(revision).toBe(persisted?.updatedAt);
});
