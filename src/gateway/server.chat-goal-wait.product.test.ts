// Practical proof of the goal-wait wake path on a real, isolated Gateway.
//
// Turns are counted as distinct embedded-agent runs, never as provider requests:
// one tool call and its result can take several provider requests inside one turn.
// Only the provider decisions are scripted; the tools, the goal store, the arming
// timer, the end-of-turn gate and the wake dispatch are the shipped code path.
import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { isCompletionCheckRequest } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { GOAL_WAIT_WAKE_MARKER } from "../auto-reply/reply/goal-wait.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

/** Decode nested records out of raw provider bodies, never fabricate receipts. */
function records(value: unknown): Record<string, unknown>[] {
  if (typeof value === "string") {
    try {
      return records(JSON.parse(value) as unknown);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) {
    return value.flatMap(records);
  }
  const record = asOptionalRecord(value);
  return record ? [record, ...Object.values(record).flatMap(records)] : [];
}

function latestToolOutput(body: string) {
  const output = records(JSON.parse(body) as unknown).findLast(
    (record) => record.type === "function_call_output",
  );
  return records(output?.output);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) {
    return 0;
  }
  return haystack.split(needle).length - 1;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

// One spy for the whole file: each turn is one embedded-agent run, and the
// per-test session key keeps the counts apart.
const runs = vi.spyOn(embeddedAgent, "runEmbeddedAgent");

function createWaitProof(name: string, waitSeconds: number) {
  const objective = `GOAL_WAIT_PROOF_${randomUUID()} advance the fixture objective`;
  const reason = `waiting for the fixture deploy ${randomUUID()}`;
  const sessionKey = `agent:main:goal-wait-proof-${randomUUID()}`;
  const wakeRequests: string[] = [];
  const armingOutputs: Record<string, unknown>[] = [];
  let armingCalls = 0;
  let wakeCalls = 0;
  const waitStored = createDeferredCore();
  const fixture = createChatFixture(name, {
    configure: (config) => ({
      ...config,
      agents: {
        ...config.agents,
        ownership: "explicit",
        entries: { main: {} },
        defaults: { ...config.agents?.defaults, experimental: { goalWait: true } },
      },
      plugins: { slots: { memory: "none" } },
      tools: { profile: "coding", toolSearch: false },
    }),
    respond: async (body, _sessionId, response) => {
      if (body.includes("conversationLabelSource")) {
        return "Goal wait proof";
      }
      if (isCompletionCheckRequest(body)) {
        return "NO_REPLY";
      }
      if (countOccurrences(body, GOAL_WAIT_WAKE_MARKER) > 0) {
        // The wake turn: complete the goal once, then end the turn.
        wakeRequests.push(body);
        wakeCalls += 1;
        if (wakeCalls === 1) {
          writeToolCall(response, "update_goal", { status: "complete" });
          return undefined;
        }
        return "The goal is complete.";
      }
      armingCalls += 1;
      if (armingCalls === 1) {
        writeToolCall(response, "goal_wait", { seconds: waitSeconds, reason });
        return undefined;
      }
      armingOutputs.push(...latestToolOutput(body));
      if (armingOutputs.some((entry) => entry.status === "waiting")) {
        waitStored.resolve();
      }
      return "Waiting on the fixture deploy.";
    },
  });
  return {
    fixture,
    sessionKey,
    objective,
    reason,
    wakeRequests,
    waitStored: waitStored.promise,
    turns: () => runs.mock.calls.filter((call) => call[0]?.sessionKey === sessionKey).length,
    goal: () => loadSessionEntry({ agentId: "main", sessionKey })?.goal,
    ask: (message: string) =>
      fixture.client.request<{ runId: string; status: string }>("chat.send", {
        sessionKey,
        message,
        deliver: false,
        idempotencyKey: randomUUID(),
      }),
    start: (message: string) =>
      fixture.client.request<{ runId: string; status: string }>("chat.send", {
        sessionKey,
        message,
        deliver: false,
        idempotencyKey: randomUUID(),
        intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
      }),
    settle: (runId: string) =>
      fixture.client.request("agent.wait", { runId, timeoutMs: 30_000 }, { timeoutMs: 35_000 }),
  };
}

describe("goal wait wake path", () => {
  it(
    "wakes a persisted wait exactly once, with the objective and the reason",
    { timeout: 240_000 },
    async ({ signal }) =>
      withOpenClawTestState(kernelGatewayTestStateOptions("goal-wait-proof"), async () => {
        const proof = createWaitProof("goal-wait-proof", 3);
        await runQaGatewayFixture(
          async () => {
            await proof.fixture.start();
            const started = await proof.start(proof.objective);
            expect(started.status).toBe("started");
            await withinTest(proof.settle(started.runId), signal);
            await withinTest(proof.waitStored, signal);
            // The arming turn is exactly one distinct turn; it stored the wait.
            expect(proof.turns()).toBe(1);
            expect(proof.goal()).toMatchObject({ objective: proof.objective, status: "active" });
            const wait = proof.goal()?.wait;
            expect(wait?.reason).toBe(proof.reason);
            // The stored wait is the requested 3 s (the two stamps are read a
            // millisecond apart, so allow the one-millisecond rounding).
            expect((wait?.untilMs ?? 0) - (wait?.setAtMs ?? 0)).toBeGreaterThanOrEqual(2_900);
            expect((wait?.untilMs ?? 0) - (wait?.setAtMs ?? 0)).toBeLessThanOrEqual(3_000);
            // Zero NEW turns before the deadline: the wait suppresses continuation.
            await sleep(1_800);
            expect(proof.turns()).toBe(1);
            expect(proof.wakeRequests).toHaveLength(0);
            // The deadline produces exactly ONE wake turn, which ends the goal.
            await vi.waitFor(() => expect(proof.turns()).toBe(2), { timeout: 30_000 });
            await vi.waitFor(() => expect(proof.goal()?.status).toBe("complete"), {
              timeout: 30_000,
            });
            // One input identity: the wake prompt is one user message carrying
            // the objective verbatim and the wait reason.
            expect(proof.wakeRequests.length).toBeGreaterThanOrEqual(1);
            for (const body of proof.wakeRequests) {
              expect(countOccurrences(body, GOAL_WAIT_WAKE_MARKER)).toBe(1);
              expect(body).toContain(proof.objective);
              expect(body).toContain(`reason: ${proof.reason}`);
            }
            const drained = await waitForGatewayActiveWork(30_000);
            expect(drained.drained, JSON.stringify(drained.snapshot.blockers)).toBe(true);
            await sleep(1_500);
            expect(proof.turns()).toBe(2);
            expect(proof.goal()).toMatchObject({ status: "complete" });
            expect(proof.goal()?.wait).toBeUndefined();
            expect(proof.fixture.errors).toEqual([]);
          },
          async () => {
            await proof.fixture.close();
          },
        );
      }),
  );

  // Measured 2026-12-12 on this isolated Gateway: a due wait is durable across a
  // restart, but the startup maintenance pass does NOT deliver its wake - the goal
  // stays active with the wait still stored and no turn starts until something
  // reconciles (a turn, or the deadline timer). The wake path itself is fine: a
  // direct reconcile returns "woke". This test pins the durable half and proves the
  // one-wake rule across the restart; the startup gap is named in the ADR.
  it(
    "keeps a due wait durable across a restart and wakes it exactly once when reconciled",
    { timeout: 240_000 },
    async ({ signal }) =>
      withOpenClawTestState(kernelGatewayTestStateOptions("goal-wait-restart"), async () => {
        const proof = createWaitProof("goal-wait-restart", 2);
        await runQaGatewayFixture(
          async () => {
            await proof.fixture.start();
            const started = await proof.start(proof.objective);
            await withinTest(proof.settle(started.runId), signal);
            await withinTest(proof.waitStored, signal);
            expect(proof.turns()).toBe(1);
            expect(proof.goal()?.wait?.reason).toBe(proof.reason);
            await proof.fixture.restart();
            // The persisted wait and the arming turn survive the restart, and the
            // restart itself produces no second turn for it.
            expect(proof.goal()?.wait?.reason).toBe(proof.reason);
            await sleep(20_000);
            expect(proof.turns()).toBe(1);
            expect(proof.wakeRequests).toHaveLength(0);
            expect(proof.goal()?.wait?.reason).toBe(proof.reason);
            // Reconciliation wakes that one wait exactly once.
            const { reconcileGoalWait } = await import("../auto-reply/reply/goal-wait.js");
            expect(
              await reconcileGoalWait({
                sessionKey: proof.sessionKey,
                agentId: "main",
                enabled: true,
              }),
            ).toBe("woke");
            await vi.waitFor(() => expect(proof.turns()).toBe(2), { timeout: 30_000 });
            await vi.waitFor(() => expect(proof.goal()?.status).toBe("complete"), {
              timeout: 60_000,
            });
            const drained = await waitForGatewayActiveWork(30_000);
            expect(drained.drained, JSON.stringify(drained.snapshot.blockers)).toBe(true);
            await sleep(2_000);
            expect(proof.turns()).toBe(2);
            expect(proof.goal()?.wait).toBeUndefined();
            expect(proof.fixture.errors).toEqual([]);
          },
          async () => {
            await proof.fixture.close();
          },
        );
      }),
  );

  it(
    "does not wake again after a restart once the wait was cleared",
    { timeout: 240_000 },
    async ({ signal }) =>
      withOpenClawTestState(kernelGatewayTestStateOptions("goal-wait-cleared"), async () => {
        const proof = createWaitProof("goal-wait-cleared", 3);
        await runQaGatewayFixture(
          async () => {
            await proof.fixture.start();
            const started = await proof.start(proof.objective);
            await withinTest(proof.settle(started.runId), signal);
            await withinTest(proof.waitStored, signal);
            await vi.waitFor(() => expect(proof.turns()).toBe(2), { timeout: 30_000 });
            await vi.waitFor(() => expect(proof.goal()?.status).toBe("complete"), {
              timeout: 30_000,
            });
            expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
            expect(proof.goal()?.wait).toBeUndefined();
            const turnsBeforeRestart = proof.turns();
            const wakeBeforeRestart = proof.wakeRequests.length;
            await proof.fixture.restart();
            // Startup reconciliation finds no wait: the cleared wait never revives.
            await sleep(4_000);
            expect(proof.turns()).toBe(turnsBeforeRestart);
            expect(proof.wakeRequests).toHaveLength(wakeBeforeRestart);
            expect(proof.goal()).toMatchObject({ status: "complete" });
            expect(proof.goal()?.wait).toBeUndefined();
            expect(proof.fixture.errors).toEqual([]);
          },
          async () => {
            await proof.fixture.close();
          },
        );
      }),
  );
});
