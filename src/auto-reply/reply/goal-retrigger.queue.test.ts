import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { withSessionControllerSource } from "../../sessions/session-controller.context.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import {
  retireSessionControllerInput,
  sessionControllerMailboxes,
} from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { enqueueGoalRetriggerOnIncompleteTurn } from "./goal-continuation.js";
import { createQueueTestRun, installQueueRuntimeErrorSilencer } from "./queue.test-helpers.js";
import { enqueueFollowupRun, getFollowupQueueDepth } from "./queue/enqueue.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import type { FollowupRun } from "./queue/types.js";

// mock-isolation: The store read and the budget advance are the only I/O the net
// needs; the mailbox and queue below are the real production ones.
const store = vi.hoisted(() => ({ read: vi.fn(), advance: vi.fn() }));
vi.mock("../../config/sessions/session-entry-read-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/session-entry-read-runtime.js")>()),
  readSessionEntryReadOnlyInWorker: (params: unknown) => store.read(params),
}));
vi.mock("../../config/sessions/goals.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/goals.js")>()),
  advanceSessionGoalContinuation: (params: unknown) => store.advance(params),
}));
// mock-isolation: The net's child gate is answered without restoring the real
// process registry (which needs a prepared runtime config).
const children = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
vi.mock("../../agents/subagents/registry/subagent-registry.js", () => ({
  listUnsettledRequesterChildren: children,
}));

installQueueRuntimeErrorSilencer();

const STORE_PATH = "/fixture/sessions.json";
const AGENT_ID = "main";
const SESSION_KEY = "agent:main:goal-fifo";
const settings = { mode: "followup" as const, debounceMs: 0, cap: 50 };

let sequence = 0;
let key = SESSION_KEY;
let sessionId = "goal-fifo-session";
const operations = new Set<ReplyOperation>();

function goalEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId,
    lifecycleRevision: "revision-1",
    updatedAt: 2_000,
    goal: {
      schemaVersion: 1,
      id: "goal-fifo",
      status: "active",
      objective: "Finish the FIFO checklist",
      createdAt: 1_000,
      updatedAt: 1_000,
      tokenStart: 0,
      tokensUsed: 0,
      continuationTurns: 1,
    },
    ...overrides,
  };
}

function userTurn(prompt: string): FollowupRun {
  return createQueueTestRun(
    { prompt, messageId: `user-${++sequence}`, enqueuedAt: 1_000 + sequence },
    { agentId: AGENT_ID, sessionKey: key, sessionId },
  );
}

function goalWake(): FollowupRun {
  return {
    ...createQueueTestRun(
      {
        prompt: "automatic goal wake",
        messageId: `wake-${++sequence}`,
        enqueuedAt: 1_000 + sequence,
      },
      { agentId: AGENT_ID, sessionKey: key, sessionId },
    ),
    goalContinuation: { sessionId, lifecycleRevision: "revision-1", goalId: "goal-fifo" },
  };
}

/** Mirrors the queue's own selection: the head item among not-in-flight sources. */
function pendingOrder(): string[] {
  const queue = getExistingFollowupQueue(key);
  if (!queue) {
    return [];
  }
  return queue.items
    .filter((item) => !queue.inFlight.has(item))
    .map((item) => {
      if (!item.goalContinuation) {
        return item.prompt;
      }
      // The net's nudge carries the system prompt; the original wake does not.
      return item.prompt.includes("Advance the active goal") ? "continuation" : "wake";
    });
}

function newOperation(): ReplyOperation {
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId,
    resetTriggered: false,
  });
  operations.add(operation);
  return operation;
}

async function runNet(operation: ReplyOperation, base: FollowupRun) {
  return enqueueGoalRetriggerOnIncompleteTurn({
    base,
    result: { meta: { durationMs: 1, stopReason: "aborted", aborted: true }, payloads: [] },
    sessionKey: key,
    storePath: STORE_PATH,
    queueKey: key,
    settings,
    initialGoalId: "goal-fifo",
    operation,
    runFollowup: async () => {},
  });
}

beforeEach(() => {
  const n = ++sequence;
  key = `${SESSION_KEY}-${n}`;
  sessionId = `goal-fifo-session-${n}`;
  store.read.mockReset().mockResolvedValue(goalEntry());
  store.advance.mockReset().mockResolvedValue({ status: "advanced" });
  children.mockReset().mockResolvedValue([]);
});
afterEach(async () => {
  for (const mailbox of sessionControllerMailboxes()) {
    const inputs = [...mailbox.entries];
    inputs.forEach(retireSessionControllerInput);
    await Promise.all(inputs.map((input) => input.settlement.promise));
  }
  for (const operation of operations) {
    operation.complete();
  }
  await Promise.all([...operations].map((operation) => operation.ownerSettlement));
  operations.clear();
  clearFollowupQueue(key);
});

it("a displaced goal wake is dropped and the user turn takes the real mailbox head (FIFO)", async () => {
  const operation = newOperation();
  // 1. The automatic goal wake is queued first.
  enqueueFollowupRun(key, goalWake(), settings, "message-id", undefined, false, {
    storePath: STORE_PATH,
  });
  expect(pendingOrder()).toEqual(["wake"]);
  // 2. Real user input arrives: upstream displacement drops the queued wake and
  //    the user turn takes the head — exactly the original faller's precondition.
  const userRun = userTurn("real user input");
  enqueueFollowupRun(key, userRun, settings, "message-id", undefined, false, {
    storePath: STORE_PATH,
  });
  expect(pendingOrder()).toEqual(["real user input"]);
  expect(getFollowupQueueDepth(key)).toBe(1);

  // 3. The user turn ends without a continuation; its finalize seam runs the net
  //    inside the user turn's own source context (so its own queued input is the
  //    current one, not "pending work"). The net re-enqueues one continuation.
  const enqueued = await withSessionControllerSource(userRun.controllerInput!, () =>
    runNet(operation, userRun),
  );
  expect(enqueued).toBe(true);
  // The net adds one continuation behind the undisplaced user turn, FIFO.
  expect(pendingOrder()).toEqual(["real user input", "continuation"]);
  expect(getFollowupQueueDepth(key)).toBe(2);
});

it("does not double-enqueue while real queue work is still pending", async () => {
  const operation = newOperation();
  const userRun = userTurn("still pending");
  enqueueFollowupRun(key, userRun, settings, "message-id", undefined, false, {
    storePath: STORE_PATH,
  });
  // A second, distinct user input is queued: the net must see pending work and bail.
  enqueueFollowupRun(key, userTurn("second pending"), settings, "message-id", undefined, false, {
    storePath: STORE_PATH,
  });
  const enqueued = await withSessionControllerSource(userRun.controllerInput!, () =>
    runNet(operation, userRun),
  );
  expect(enqueued).toBe(false);
  expect(getFollowupQueueDepth(key)).toBe(2);
});
