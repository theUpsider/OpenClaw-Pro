// Workboard tests cover the cap on repeated pre-claim start failures in scheduled dispatch.
import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DISPATCH_MAX_START_FAILURES,
  dispatchAndStartWorkboardCards,
  resolveWorkboardMaxDispatchStartFailures,
} from "./dispatcher.js";
import type { WorkboardStore } from "./store.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

const sessionStore = vi.hoisted(() => ({ archived: false }));

vi.mock("openclaw/plugin-sdk/session-store-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/session-store-runtime")>();
  return {
    ...actual,
    getSessionEntryAsync: vi.fn(async () =>
      sessionStore.archived ? { sessionId: "archived-worker", archivedAt: 1 } : undefined,
    ),
  };
});

const ARCHIVED_MESSAGE = "The worker session for this card is archived.";

async function read(store: WorkboardStore, id: string) {
  return expectDefined(await store.get(id), "card");
}

function dispatch(
  store: WorkboardStore,
  run: Parameters<typeof dispatchAndStartWorkboardCards>[0]["subagent"]["run"],
  options: { maxStartFailures?: number; cardId?: string } = {},
) {
  return dispatchAndStartWorkboardCards({
    store,
    subagent: { run },
    options: {
      maxStarts: 3,
      resolveAgentWorkspace: () => "/workspace",
      workspaceAccess: { unrestricted: true },
      ...options,
    },
  });
}

async function readyCard(store: WorkboardStore) {
  return await store.create({ title: "Archived worker card", status: "ready", agentId: "main" });
}

describe("Workboard dispatch start-failure cap", () => {
  beforeEach(() => {
    sessionStore.archived = true;
  });

  it("blocks a card after the default number of failed starts and stops retrying it", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await readyCard(store);
    const run = vi.fn().mockResolvedValue({ runId: "run-1" });
    expect(DEFAULT_DISPATCH_MAX_START_FAILURES).toBe(3);

    for (const expected of [1, 2]) {
      const result = await dispatch(store, run);
      expect(result.startFailures).toEqual([
        expect.objectContaining({
          cardId: card.id,
          error: expect.stringContaining(ARCHIVED_MESSAGE),
        }),
      ]);
      expect(result.startFailures[0]?.blocked).toBeUndefined();
      const current = await read(store, card.id);
      expect(current.status).toBe("ready");
      expect(current.metadata?.automation?.dispatchStartFailures).toEqual(
        expect.objectContaining({
          count: expected,
          lastError: expect.stringContaining(ARCHIVED_MESSAGE),
        }),
      );
    }

    const third = await dispatch(store, run);
    expect(third.startFailures).toEqual([
      expect.objectContaining({ cardId: card.id, blocked: true }),
    ]);
    const blocked = await read(store, card.id);
    expect(blocked.status).toBe("blocked");
    expect(blocked.metadata?.automation?.dispatchStartFailures?.count).toBe(3);
    const reason = JSON.stringify(blocked.metadata?.comments?.at(-1) ?? {});
    expect(reason).toContain("Dispatcher stopped after 3 failed start attempts");
    expect(reason).toContain(ARCHIVED_MESSAGE);

    const logsBefore = blocked.metadata?.workerLogs?.length ?? 0;
    const fourth = await dispatch(store, run);
    expect(fourth.startFailures).toEqual([]);
    const after = await read(store, card.id);
    expect(after.status).toBe("blocked");
    expect(after.metadata?.workerLogs?.length ?? 0).toBe(logsBefore);
    expect(run).not.toHaveBeenCalled();
  });

  it("honours a configured limit", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await readyCard(store);
    const run = vi.fn();
    for (let pass = 1; pass <= 4; pass += 1) {
      await dispatch(store, run, { maxStartFailures: 5 });
      expect((await read(store, card.id)).status).toBe("ready");
    }
    await dispatch(store, run, { maxStartFailures: 5 });
    const blocked = await read(store, card.id);
    expect(blocked.status).toBe("blocked");
    expect(blocked.metadata?.automation?.dispatchStartFailures?.count).toBe(5);
  });

  it("clears the count when a later start succeeds", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await readyCard(store);
    const run = vi.fn().mockResolvedValue({ runId: "run-ok" });
    await dispatch(store, run);
    expect((await read(store, card.id)).metadata?.automation?.dispatchStartFailures?.count).toBe(1);

    sessionStore.archived = false;
    const result = await dispatch(store, run);
    expect(result.started.map((entry) => entry.cardId)).toEqual([card.id]);
    expect(
      (await read(store, card.id)).metadata?.automation?.dispatchStartFailures,
    ).toBeUndefined();
  });

  it("grants a fresh budget when the operator moves the blocked card back", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await readyCard(store);
    const run = vi.fn();
    for (let pass = 0; pass < 3; pass += 1) {
      await dispatch(store, run);
    }
    expect((await read(store, card.id)).status).toBe("blocked");

    const reopened = await store.update(card.id, { status: "ready" });
    expect(reopened.metadata?.automation?.dispatchStartFailures).toBeUndefined();
    await dispatch(store, run);
    const current = await read(store, card.id);
    expect(current.status).toBe("ready");
    expect(current.metadata?.automation?.dispatchStartFailures?.count).toBe(1);
  });

  it("does not count explicit single-card starts", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await readyCard(store);
    const run = vi.fn();
    for (let pass = 0; pass < 4; pass += 1) {
      const result = await dispatch(store, run, { cardId: card.id, maxStartFailures: 1 });
      expect(result.startFailures[0]?.error).toContain(ARCHIVED_MESSAGE);
    }
    const current = await read(store, card.id);
    expect(current.status).toBe("ready");
    expect(current.metadata?.automation?.dispatchStartFailures).toBeUndefined();
  });

  it("leaves a card alone when its status changed after selection", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await readyCard(store);
    await store.update(card.id, { status: "todo" });
    const recorded = await store.recordDispatchStartFailure(card.id, {
      error: "boom",
      expectedStatus: "ready",
      maxStartFailures: 1,
      now: Date.now(),
    });
    expect(recorded).toBeUndefined();
    const current = await read(store, card.id);
    expect(current.status).toBe("todo");
    expect(current.metadata?.automation?.dispatchStartFailures).toBeUndefined();
  });

  it("reads the plugin config and falls back to the default", () => {
    expect(resolveWorkboardMaxDispatchStartFailures(undefined)).toBe(3);
    expect(resolveWorkboardMaxDispatchStartFailures({})).toBe(3);
    expect(resolveWorkboardMaxDispatchStartFailures({ maxDispatchStartFailures: 7 })).toBe(7);
    expect(resolveWorkboardMaxDispatchStartFailures({ maxDispatchStartFailures: 0 })).toBe(3);
    expect(resolveWorkboardMaxDispatchStartFailures({ maxDispatchStartFailures: 2.5 })).toBe(3);
  });
});
