import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWorkboardWorkerLivenessProbe,
  WORKBOARD_CLAIM_MAX_UNATTENDED_MS,
  type WorkboardWorkerLivenessProbe,
} from "./claim-liveness.js";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

const options = { maxStarts: 1, workspaceAccess: { unrestricted: true } } as const;
const MINUTE = 60_000;
const start = Date.parse("2026-12-24T10:00:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
});
afterEach(() => {
  vi.useRealTimers();
});

async function startedCard(probe: WorkboardWorkerLivenessProbe) {
  const store = createWorkboardSqliteTestStore();
  store.setWorkerLivenessProbe(probe);
  const card = await store.create({
    title: "Waiting worker",
    status: "ready",
    workspaceAccess: { unrestricted: true },
  });
  const run = vi.fn(async (input: { idempotencyKey?: string }) => ({
    runId: `run-for-${input.idempotencyKey}`,
  }));
  await dispatchAndStartWorkboardCards({ store, subagent: { run }, options });
  return { store, run, id: card.id };
}

/** Advances like the minute-wise lifecycle sweep, then runs a dispatch pass. */
async function passTime(
  store: ReturnType<typeof createWorkboardSqliteTestStore>,
  durationMs: number,
) {
  for (let elapsed = 0; elapsed < durationMs; elapsed += 5 * MINUTE) {
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    await store.renewLiveClaims(await store.list(), Date.now());
  }
  await store.dispatch(Date.now());
}

describe("Workboard claims of waiting workers", () => {
  it("keeps the claim of a worker that still owes a result, without faking a heartbeat", async () => {
    const { store, id } = await startedCard(async () => true);

    await passTime(store, 90 * MINUTE);

    const card = await store.get(id);
    expect(card?.status).toBe("running");
    expect(card?.metadata?.claim?.lastHeartbeatAt).toBe(start);
  });

  it("expires the claim on the usual deadline once nothing can wake the worker", async () => {
    const { store, id } = await startedCard(async () => false);

    await passTime(store, 40 * MINUTE);

    expect((await store.get(id))?.status).toBe("blocked");
  });

  it("detects a sub-agent that dies after renewals within one lease", async () => {
    let alive = true;
    const { store, id } = await startedCard(async () => alive);
    await passTime(store, 90 * MINUTE);
    alive = false;

    await passTime(store, 40 * MINUTE);

    expect((await store.get(id))?.status).toBe("blocked");
  });

  it("does not renew on an unreadable session", async () => {
    const { store, id } = await startedCard(async () => {
      throw new Error("gateway unavailable");
    });

    await passTime(store, 40 * MINUTE);

    expect((await store.get(id))?.status).toBe("blocked");
  });

  it("stops renewing at the ceiling since the last heartbeat", async () => {
    const { store, id } = await startedCard(async () => true);
    await passTime(store, WORKBOARD_CLAIM_MAX_UNATTENDED_MS - 10 * MINUTE);
    expect((await store.get(id))?.status).toBe("running");

    await passTime(store, 30 * MINUTE);

    expect((await store.get(id))?.status).toBe("blocked");
  });

  it("restores the original lease on the next heartbeat", async () => {
    const { store, id } = await startedCard(async () => true);
    await passTime(store, WORKBOARD_CLAIM_MAX_UNATTENDED_MS - 10 * MINUTE);

    const card = await store.heartbeat(id, {
      ownerId: (await store.get(id))!.metadata!.claim!.ownerId,
    });

    expect(card.metadata?.claim?.expiresAt).toBe(Date.now() + 30 * MINUTE);
    expect(card.metadata?.claim?.ttlMs).toBeUndefined();
  });

  it("does not start a second run while the previous worker session is alive", async () => {
    const { store, run, id } = await startedCard(async () => true);
    await store.block(id, { reason: "operator reset" }, null);
    await store.releaseClaim(id, { status: "ready" }, null);
    await store.update(id, { status: "ready" });

    const result = await dispatchAndStartWorkboardCards({ store, subagent: { run }, options });

    expect(run).toHaveBeenCalledOnce();
    expect(result.skipped).toEqual([
      expect.objectContaining({ cardId: id, reason: "session_alive" }),
    ]);
  });
});

describe("Workboard worker liveness probe", () => {
  const key = "agent:main:subagent:workboard-default-card";
  const probe = (row: Record<string, unknown> | null, pendingWake = false) =>
    createWorkboardWorkerLivenessProbe({
      gateway: {
        isAvailable: async () => true,
        request: async () => ({ session: row && { key, ...row } }),
      },
      subagent: { hasPendingWake: async () => pendingWake },
    } as never)(key);

  it.each([
    ["a running turn", { status: "running", hasActiveRun: true }, false, true],
    ["a live sub-agent", { status: "done", hasActiveSubagentRun: true }, false, true],
    ["a pending wake", { status: "done", hasActiveRun: false }, true, true],
    [
      "a yield whose sub-agent is dead",
      { status: "done", subagentRunState: "paused" },
      false,
      false,
    ],
    [
      "a yield whose sub-agent is only paused",
      { status: "done", subagentRunState: "paused", hasActiveSubagentRun: true },
      false,
      false,
    ],
    ["a finished session", { status: "done", hasActiveRun: false }, false, false],
    ["a killed session", { status: "killed", hasActiveSubagentRun: true }, true, false],
    ["a lost run after restart", { status: "running", hasActiveRun: false }, false, false],
    ["a missing session", null, true, false],
  ])("judges %s", async (_label, row, pendingWake, alive) => {
    expect(await probe(row, pendingWake)).toBe(alive);
  });
});
