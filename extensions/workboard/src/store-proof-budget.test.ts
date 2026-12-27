import { describe, expect, it } from "vitest";
import { MAX_CARD_METADATA_BYTES } from "./store-constants.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

const owner = { ownerId: "main", token: "token-1" };

function filledArtifacts() {
  return Array.from({ length: 12 }, (_, index) => ({
    id: `artifact-${index}`,
    createdAt: index + 1,
    url: `https://example.com/${index}/${"x".repeat(1900)}`,
  }));
}

function sizeWithoutProof(metadata: object | undefined) {
  const { proof: _proof, ...rest } = (metadata ?? {}) as { proof?: unknown };
  return Buffer.byteLength(JSON.stringify(rest), "utf8");
}

async function claimedCardWithProofs() {
  const store = createWorkboardSqliteTestStore();
  const card = await store.create({
    title: "Proof on a full card",
    status: "running",
    metadata: { artifacts: filledArtifacts() },
  });
  await store.claim(card.id, owner);
  for (const label of ["first", "second", "third"]) {
    await store.addProof(
      card.id,
      { label, status: "passed", command: "pnpm test", note: "y".repeat(1800) },
      owner,
    );
  }
  const stored = await store.get(card.id);
  const labels = stored?.metadata?.proof?.map((proof) => proof.label);
  expect(labels).toEqual(["first", "second", "third"]);
  expect(sizeWithoutProof(stored?.metadata)).toBeLessThanOrEqual(MAX_CARD_METADATA_BYTES);
  return { store, id: card.id, labels };
}

describe("workboard proof and the card metadata budget", () => {
  it("keeps stored proof through later comments, heartbeats and status changes", async () => {
    const { store, id, labels } = await claimedCardWithProofs();
    const proofLabels = (card: Awaited<ReturnType<typeof store.get>>) =>
      card?.metadata?.proof?.map((proof) => proof.label);

    const commented = await store.addComment(id, { body: "c".repeat(1500) });
    expect(proofLabels(commented)).toEqual(labels);

    const beat = await store.heartbeat(id, { ...owner, note: "still working" });
    expect(proofLabels(beat)).toEqual(labels);

    const review = await store.update(id, { status: "review" });
    expect(proofLabels(review)).toEqual(labels);

    const done = await store.update(id, { status: "done" });
    expect(done.status).toBe("done");
    expect(proofLabels(done)).toEqual(labels);

    expect(proofLabels(await store.get(id))).toEqual(labels);
    expect(sizeWithoutProof((await store.get(id))?.metadata)).toBeLessThanOrEqual(
      MAX_CARD_METADATA_BYTES,
    );
  });

  it("does not let proof crowd a verification out of the card", async () => {
    const { store, id, labels } = await claimedCardWithProofs();
    await store.releaseClaim(id, owner);
    await store.verify(id, { scope: "Read the proof.", outcome: "confirmed" }, { ownerId: "qa" });
    const commented = await store.addComment(id, { body: "after the verdict" });
    expect(commented.metadata?.automation?.verifications).toMatchObject([
      { checkerId: "qa", checkedOwnWork: false },
    ]);
    expect(commented.metadata?.proof?.map((proof) => proof.label)).toEqual(labels);
  });
});
