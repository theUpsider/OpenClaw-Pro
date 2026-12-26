import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { readGoalStarter } from "../../auto-reply/reply/goal-continuation.js";
import { disposeGoalWaitTimers, peekGoalWaitTimer } from "../../auto-reply/reply/goal-wait.js";
import {
  prepareReplySourceInput,
  retireUnadoptedReplySource,
} from "../../auto-reply/reply/reply-source-binding.js";
import { clearSessionGoalWait, updateSessionGoalObjective } from "../../config/sessions/goals.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore as upsertAccessorSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sqliteSchedulerClock } from "../../infra/sqlite-maintenance-fixture.test-support.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  claimSessionControllerTask,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
} from "../../sessions/session-controller.mailbox.js";
import { createDiscordNativeCommandRegistry } from "../../test-utils/channel-plugins.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { resolveGoalWaitBinding } from "../goal-wait-invocation.js";
import {
  createCreateGoalTool,
  createGetGoalTool,
  createGoalWaitTool,
  createUpdateGoalTool,
} from "./goal-tools.js";

let clock: ReturnType<typeof sqliteSchedulerClock>;
beforeAll(() => {
  clock = sqliteSchedulerClock();
});
const tempDirs = useSessionStoreTempDirs(
  (cleanup) =>
    afterAll(async () => {
      try {
        await cleanup();
        const observe = observeHostDataSql();
        try {
          await clock.advanceBy(10_000);
          expect(observe.queries).toEqual([]);
        } finally {
          observe.restore();
        }
      } finally {
        clock.restore();
      }
    }),
  "openclaw-goal-tools-",
);

async function createStoreConfig(runSessionKey = "global", entry: Partial<SessionEntry> = {}) {
  const dir = tempDirs.make();
  const template = path.join(dir, "{agentId}", "sessions.json");
  const config: OpenClawConfig = { session: { store: template } };
  const storePath = resolveSessionStorePathCore(template, {
    agentId: runSessionKey === "global" ? "research" : "ops",
  });
  await upsertAccessorSessionEntry(
    { storePath, sessionKey: runSessionKey },
    { sessionId: "sess-global", updatedAt: 1, ...entry },
  );
  return {
    options: { agentSessionKey: "global", runSessionKey, sessionAgentId: "research", config },
    storePath,
    scope: { storePath, sessionKey: runSessionKey },
    readGoal: (agentId?: string) =>
      loadSessionEntry({
        storePath: agentId ? resolveSessionStorePathCore(template, { agentId }) : storePath,
        sessionKey: runSessionKey,
      })?.goal,
  };
}

function propertiesOf(schema: unknown) {
  if (!Type.IsObject(schema)) {
    throw new Error("expected an object schema");
  }
  return schema.properties;
}

function withGoalWait<
  T extends { runSessionKey: string; sessionAgentId: string; config: OpenClawConfig },
>(options: T) {
  const config: OpenClawConfig = {
    ...options.config,
    agents: { defaults: { experimental: { goalWait: true } } },
  };
  return {
    ...options,
    config,
    goalWaitBinding: resolveGoalWaitBinding({
      sessionKey: options.runSessionKey,
      agentId: options.sessionAgentId,
      config,
    }),
  };
}

function makeGoal(overrides: Partial<NonNullable<SessionEntry["goal"]>>) {
  return {
    schemaVersion: 1 as const,
    id: "goal-1",
    objective: "ship",
    status: "active" as const,
    createdAt: 1,
    updatedAt: 1,
    tokenStart: 0,
    tokenStartFresh: true,
    tokensUsed: 0,
    continuationTurns: 0,
    ...overrides,
  };
}

describe("goal tools", () => {
  it("offers the verification opt-in only while the global switch is on", () => {
    // F10: with the gate globally disabled the tool surface must stay as it was
    // instead of advertising a parameter that could never take effect. With the
    // gate on, the parameter is offered and the schema is reused per variant.
    const off = createCreateGoalTool({ agentSessionKey: "agent:one:main", config: {} });
    const offAgain = createCreateGoalTool({ agentSessionKey: "agent:two:main", config: {} });
    expect(Object.keys(propertiesOf(off.parameters))).toEqual(["objective", "token_budget"]);
    expect(offAgain.parameters).toBe(off.parameters);
    const on = createCreateGoalTool({
      agentSessionKey: "agent:one:main",
      config: {
        agents: { defaults: { experimental: { goalCompletionVerification: true } } },
      } as OpenClawConfig,
    });
    expect(Object.keys(propertiesOf(on.parameters))).toEqual([
      "objective",
      "token_budget",
      "verify_completion",
    ]);
    // The disabled variant is still the one a disabled config resolves to.
    expect(on.parameters).not.toBe(off.parameters);
  });

  it("keeps get_goal read-only when accounting changes are projected", async () => {
    const { options, readGoal } = await createStoreConfig("global", {
      totalTokens: 125,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      goal: makeGoal({ tokenStart: 100, tokenBudget: 20, tokensUsed: 20 }),
    });
    const result = await createGetGoalTool(options).execute("call-1", {});
    expect(result.details).toMatchObject({ goal: { status: "budget_limited" } });
    expect(readGoal()?.status).toBe("active");
  });

  it.each(["blocked", "paused", "complete", "budget_limited", "usage_limited"] as const)(
    "keeps an inactive %s goal separate from current-turn authority",
    async (status) => {
      const { options, readGoal } = await createStoreConfig("global", {
        goal: makeGoal({ status, lastStatusNote: "Waiting on an earlier prerequisite" }),
      });
      const before = readGoal();
      const result = await createGetGoalTool(options).execute("call-inactive-goal", {});

      expect(result.details).toMatchObject({
        goal: { status },
        nextAction: expect.stringContaining("Goal Resume is not a prerequisite for this turn"),
      });
      expect(result.details).toHaveProperty(
        "nextAction",
        expect.stringContaining("within its actual permissions"),
      );
      expect(readGoal()).toEqual(before);
    },
  );

  it.each([
    { sessionKey: "global", budget: 100, otherAgent: "main" },
    { sessionKey: "agent:ops:main", budget: undefined, otherAgent: "research" },
  ])(
    "creates a goal in the owning store for $sessionKey",
    async ({ sessionKey, budget, otherAgent }) => {
      const { options, readGoal } = await createStoreConfig(sessionKey);
      const tool = createCreateGoalTool(options);
      const args = {
        objective: "ship work",
        ...(budget === undefined ? {} : { token_budget: budget }),
      };
      expect(Value.Check(tool.parameters, args)).toBe(true);
      await tool.execute("call-1", args);
      expect(readGoal()).toMatchObject({
        objective: "ship work",
        ...(budget === undefined ? {} : { tokenBudget: budget }),
      });
      expect(readGoal(otherAgent)).toBeUndefined();
    },
  );

  it.each(["42.9", 0])("rejects invalid token budget %s", async (tokenBudget) => {
    const { options, readGoal } = await createStoreConfig();
    const tool = createCreateGoalTool(options);
    await expect(
      tool.execute("call-invalid-budget", { objective: "ship", token_budget: tokenBudget }),
    ).rejects.toThrow("token_budget must be a positive integer");

    expect(readGoal()).toBeUndefined();
  });

  it.each(["complete", "active", "paused", "blocked", "budget_limited", "usage_limited"] as const)(
    "starts a fresh goal only when the existing %s goal is complete",
    async (status) => {
      const previous = makeGoal({
        status,
        tokensUsed: 100,
        tokenBudget: 100,
        continuationTurns: 4,
        ...(status === "complete" ? { completedAt: 2 } : {}),
      });
      const { options, readGoal } = await createStoreConfig("global", {
        goal: previous,
        totalTokens: 500,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      });
      const creation = createCreateGoalTool(options).execute("next-goal", {
        objective: "Verify the next task",
      });
      if (status !== "complete") {
        await expect(creation).rejects.toThrow("goal already exists");
        expect(readGoal()).toEqual(previous);
        return;
      }
      expect((await creation).details).toMatchObject({ status: "created" });
      const goal = readGoal();
      expect(goal).toMatchObject({
        objective: "Verify the next task",
        status: "active",
        tokenStart: 500,
        tokensUsed: 0,
        continuationTurns: 0,
      });
      expect(goal?.id).not.toBe(previous.id);
      expect(goal?.completedAt).toBeUndefined();
      expect(goal?.tokenBudget).toBeUndefined();
    },
  );

  it("resumes the blocked goal in place, then clears it without completing it", async () => {
    const previous = makeGoal({
      status: "blocked",
      tokensUsed: 12,
      tokenBudget: 100,
      continuationTurns: 4,
    });
    const { options, readGoal } = await createStoreConfig("agent:ops:main", { goal: previous });
    const tool = createUpdateGoalTool(options);
    const resume = { status: "resume", goal_id: previous.id };
    expect(Value.Check(tool.parameters, resume)).toBe(true);
    await tool.execute("resume", resume);
    expect(readGoal()).toMatchObject({
      ...previous,
      continuationTurns: 0,
      updatedAt: expect.any(Number),
      status: "active",
    });

    const clear = { status: "clear", goal_id: previous.id };
    expect(Value.Check(tool.parameters, clear)).toBe(true);
    expect((await tool.execute("clear", clear)).details).toMatchObject({ status: "cleared" });
    expect(readGoal()).toBeUndefined();
    await createCreateGoalTool(options).execute("replacement", { objective: "A new objective" });
    const replacement = readGoal();
    expect(replacement?.id).not.toBe(previous.id);
    expect((await tool.execute("stale-clear", clear)).details).toMatchObject({ status: "error" });
    expect(readGoal()).toEqual(replacement);
  });

  it.each(["paused", "complete", "budget_limited", "usage_limited"] as const)(
    "resumes a %s goal with the same accounting as an operator resume",
    async (status) => {
      const limited = status.endsWith("_limited");
      const previous = makeGoal({
        status,
        tokenStart: 100,
        tokensUsed: limited ? 100 : 12,
        tokenBudget: 100,
        continuationTurns: 4,
        ...(status === "complete" ? { completedAt: 3 } : {}),
      });
      const totalTokens = 100 + previous.tokensUsed;
      const { options, readGoal } = await createStoreConfig("global", {
        goal: previous,
        totalTokens,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      });
      const result = await createUpdateGoalTool(options).execute("resume", {
        status: "resume",
        goal_id: previous.id,
      });
      expect(result.details).toMatchObject({ status: "updated" });
      expect(readGoal()).toMatchObject({
        id: previous.id,
        status: "active",
        tokenStart: limited ? totalTokens : previous.tokenStart,
        tokensUsed: limited ? 0 : previous.tokensUsed,
        tokenBudget: previous.tokenBudget,
        continuationTurns: 0,
      });
      expect(readGoal()?.completedAt).toBeUndefined();
    },
  );

  it("refuses missing and foreign goal IDs without mutating either session", async () => {
    const own = makeGoal({ status: "blocked" });
    const other = makeGoal({ id: "foreign-goal", status: "paused" });
    const { options, scope, readGoal } = await createStoreConfig("agent:ops:main", { goal: own });
    const foreign = { ...scope, sessionKey: "agent:ops:other" };
    await upsertAccessorSessionEntry(foreign, { sessionId: "other", updatedAt: 1, goal: other });
    const tool = createUpdateGoalTool(options);
    for (const status of ["resume", "clear"]) {
      await expect(tool.execute(status, { status })).rejects.toThrow("goal_id");
      const result = await tool.execute(status, { status, goal_id: other.id });
      expect(result.details).toMatchObject({ status: "error" });
    }
    expect(readGoal()).toEqual(own);
    expect(loadSessionEntry(foreign)?.goal).toEqual(other);
  });

  it("records the tool run's operator as the starter of the goal it creates", async () => {
    const { options, scope } = await createStoreConfig("agent:ops:main");
    const alice = createTestOperatorAuthority({ profileId: "alice", scopes: ["operator.write"] });
    const result = await createCreateGoalTool({
      ...options,
      pluginExecutionAuthority: alice,
    }).execute("call-create", { objective: "ship" });
    const goalId = (result.details as { goal: { id: string } }).goal.id;
    expect(readGoalStarter({ sessionKey: scope.sessionKey, goalId })).toBe(alice);
  });

  it("returns actionable guidance when goal is already complete", async () => {
    const { options, readGoal } = await createStoreConfig("global", {
      goal: makeGoal({ status: "complete", tokensUsed: 10 }),
    });
    const tool = createUpdateGoalTool(options);
    const originalGoal = readGoal();

    const result = await tool.execute("call-already-complete", { status: "blocked" });

    expect(result.details).toMatchObject({
      status: "error",
      error: "goal is already complete",
      nextAction: expect.stringContaining("Do not retry update_goal"),
    });
    expect(readGoal()).toEqual(originalGoal);

    const repeated = await tool.execute("call-complete-again", { status: "complete" });
    expect(repeated.details).toMatchObject({
      status: "updated",
      goal: { id: "goal-1", objective: "ship", status: "complete" },
      nextAction: expect.stringContaining("provide the requested visible final response"),
    });
  });

  it("stores an explicit wait for an active goal and reports the stored budget", async () => {
    const { options, readGoal } = await createStoreConfig("global", { goal: makeGoal({}) });
    const tool = createGoalWaitTool(withGoalWait(options));
    const result = await tool.execute("call-wait", {
      seconds: 900,
      reason: "waiting for CI",
      expect: "CI green",
    });
    expect(result.details).toMatchObject({
      status: "waiting",
      reason: "waiting for CI",
      waitCount: 1,
    });
    // The stored span is measured by the store's own clock tick, never an exact
    // echo of the request, so assert the requested order of magnitude instead.
    expect((result.details as { totalWaitMs: number }).totalWaitMs).toBeGreaterThan(899_000);
    expect(readGoal()?.wait?.reason).toBe("waiting for CI");
    expect(readGoal()?.waitCount).toBe(1);
    disposeGoalWaitTimers();
  });

  it("refuses a second wait while one is stored and changes nothing", async () => {
    const { options, readGoal } = await createStoreConfig("global", { goal: makeGoal({}) });
    const tool = createGoalWaitTool(withGoalWait(options));
    const armed = await tool.execute("call-wait-1", { seconds: 900, reason: "waiting for CI" });
    expect(armed.details).toMatchObject({ status: "waiting" });
    const stored = readGoal()?.wait;
    expect(peekGoalWaitTimer("global")).toBe(stored?.untilMs);
    const refused = await tool.execute("call-wait-2", {
      seconds: 60,
      reason: "waiting for the deploy",
    });
    expect(refused.details).toMatchObject({
      status: "error",
      code: "goal-wait-already-armed",
      existingWait: { reason: "waiting for CI" },
    });
    // Exactly one wait exists per goal: the refusal touches neither the wait, nor the
    // counters, nor the armed timer, and spends no wait budget.
    expect(readGoal()?.wait?.setAtMs).toBe(stored?.setAtMs);
    expect(readGoal()?.wait?.reason).toBe("waiting for CI");
    expect(readGoal()?.wait?.untilMs).toBe(stored?.untilMs);
    expect(readGoal()?.waitCount).toBe(1);
    expect(readGoal()?.attention).toBeUndefined();
    expect(peekGoalWaitTimer("global")).toBe(stored?.untilMs);
    disposeGoalWaitTimers();
  });

  it("fails loudly without storing a wait when the switch is off or the goal is missing", async () => {
    const withGoal = await createStoreConfig("global", { goal: makeGoal({}) });
    const disabled = await createGoalWaitTool({ ...withGoal.options }).execute("call-off", {
      seconds: 60,
      reason: "waiting for CI",
    });
    expect(disabled.details).toMatchObject({ status: "error" });
    expect((disabled.details as { error: string }).error).toContain("goal_wait is disabled");
    expect(withGoal.readGoal()?.wait).toBeUndefined();
    const withoutGoal = await createStoreConfig("global");
    const missing = await createGoalWaitTool(withGoalWait(withoutGoal.options)).execute(
      "call-missing",
      { seconds: 60, reason: "waiting for CI" },
    );
    expect(missing.details).toMatchObject({ status: "error", error: "goal not found" });
  });

  it("refuses the wait once the count budget is spent and marks the goal", async () => {
    const { options, storePath } = await createStoreConfig("global", { goal: makeGoal({}) });
    const tool = createGoalWaitTool(withGoalWait(options));
    for (const [index, reason] of ["CI", "deploy", "review"].entries()) {
      const armed = await tool.execute(`call-${index}`, { seconds: 60, reason });
      expect(armed.details).toMatchObject({ status: "waiting" });
      // Exactly one wait exists per goal, so each arm is cleared before the next - the
      // sequence a real goal produces anyway (its own wake, a user turn, a resume).
      await clearSessionGoalWait({
        sessionKey: "global",
        storePath,
        agentId: "research",
        goalId: "goal-1",
      });
    }
    const refused = await tool.execute("call-fourth", { seconds: 60, reason: "fourth" });
    expect(refused.details).toMatchObject({
      status: "error",
      code: "count-budget",
      attention: "wait-budget",
    });
    disposeGoalWaitTimers();
  });
  it("can finish the goal in the turn that resumed it", async () => {
    const previous = makeGoal({ status: "blocked", tokensUsed: 12, tokenBudget: 100 });
    const { options, readGoal } = await createStoreConfig("global", {
      startedAt: 10,
      goal: previous,
    });
    const tool = createUpdateGoalTool(options);
    const resumed = await tool.execute("resume", { status: "resume", goal_id: previous.id });
    expect(resumed.details).toMatchObject({ status: "updated", goal: { status: "active" } });
    expect((await tool.execute("complete", { status: "complete" })).details).toMatchObject({
      status: "updated",
      goal: { status: "complete", id: previous.id, tokensUsed: 12, tokenBudget: 100 },
    });
    expect(readGoal()?.status).toBe("complete");
  });

  it.each(["complete", "clear"] as const)(
    "refuses %s after a newer edit to the same resumed goal",
    async (status) => {
      const previous = makeGoal({ status: "blocked" });
      const { options, scope, readGoal } = await createStoreConfig("agent:ops:main", {
        startedAt: 10,
        goal: previous,
      });
      const tool = createUpdateGoalTool(options);
      const resumed = await tool.execute("resume", { status: "resume", goal_id: previous.id });
      expect(resumed.details).toMatchObject({ status: "updated" });
      const edited = await updateSessionGoalObjective({
        ...scope,
        objective: "Review the revised item",
        now: readGoal()!.updatedAt + 1,
      });
      const result = await tool.execute(status, { status, goal_id: previous.id });
      expect(result.details).toMatchObject({
        status: "error",
        error: "goal changed after this turn started",
      });
      expect(readGoal()).toEqual(edited);
    },
  );

  it.each([
    { name: "edited during this turn", goal: { updatedAt: 20 }, refused: true },
    { name: "unchanged", goal: { updatedAt: 5 }, refused: false },
    { name: "created this turn", goal: { createdAt: 15, updatedAt: 15 }, refused: false },
    {
      name: "created this turn, then replaced",
      goal: { createdAt: 15, updatedAt: 20 },
      refused: true,
    },
    {
      name: "run outside the Gateway after an ended turn",
      goal: { updatedAt: 20 },
      endedAt: 12,
      refused: false,
    },
  ])(
    "refuses a turn's status change only when the goal changed after it started ($name)",
    async (row) => {
      const { options, readGoal } = await createStoreConfig("global", {
        startedAt: 10,
        ...("endedAt" in row ? { endedAt: row.endedAt } : {}),
        goal: makeGoal(row.goal),
      });
      const result = await createUpdateGoalTool(options).execute("call-complete", {
        status: "complete",
      });
      expect(result.details).toMatchObject(
        row.refused
          ? { status: "error", error: "goal changed after this turn started" }
          : { status: "updated", goal: { status: "complete" } },
      );
      expect(readGoal()?.status).toBe(row.refused ? "active" : "complete");
    },
  );

  async function automaticGoal() {
    const { options, scope, readGoal } = await createStoreConfig("agent:ops:main", {
      goal: makeGoal({}),
    });
    const tool = createUpdateGoalTool({
      ...options,
      inputProvenance: { kind: "internal_system", sourceTool: "session_goal_continue" },
    });
    return { scope, readGoal, tool, config: options.config };
  }

  it.each([
    ["/think high please write the checklist", "text", true, "active"],
    ["/think high\nExplain this code.", "text", true, "active"],
    ["/think high", "text", true, "complete"],
    ["/help Please explain", "text", true, "active"],
    ["/help", "text", true, "complete"],
    ["/status what's next?", "text", true, "active"],
    ["/reset soft Verify the revised checklist", "text", true, "active"],
    ["/goal status", undefined, false, "active"],
    ["/goal status", "native", false, "complete"],
  ] as const)("checks automatic completion with %s (%s)", async (body, source, text, expected) => {
    const { scope, readGoal, tool, config } = await automaticGoal();
    onTestFinished(resetPluginRuntimeStateForTest);
    setActivePluginRegistry(createDiscordNativeCommandRegistry());
    const { input } = await prepareReplySourceInput(
      {
        SessionKey: scope.sessionKey,
        Body: body,
        Surface: "discord",
        CommandAuthorized: true,
        CommandSource: source,
      },
      { ...config, commands: { text } },
      undefined,
    );
    onTestFinished(() => retireUnadoptedReplySource(input));
    await tool.execute("finish", { status: "complete" });
    expect(readGoal()?.status).toBe(expected);
  });

  it("keeps the goal active for a visible task waiting to bind its reply source", async () => {
    const { scope, readGoal, tool } = await automaticGoal();
    const reserve = () =>
      reserveSessionControllerSource(scope.sessionKey, {
        policy: { mode: "followup" },
        adapter: { scope: scope.storePath },
      });
    const active = await claimSessionControllerTask(reserve(), () => {});
    const waiting = claimSessionControllerTask(reserve(), () => {}, "visible");
    try {
      const result = await tool.execute("early", { status: "complete" });
      expect(result.details).toMatchObject({ status: "error" });
      expect(readGoal()?.status).toBe("active");
    } finally {
      releaseSessionControllerClaim(active);
      releaseSessionControllerClaim(await waiting);
    }
  });

  it("keeps missing-session failures on the generic error path", async () => {
    const dir = tempDirs.make();
    const tool = createUpdateGoalTool({
      agentSessionKey: "global",
      sessionAgentId: "research",
      config: { session: { store: path.join(dir, "{agentId}", "sessions.json") } },
    });

    await expect(tool.execute("call-missing-session", { status: "blocked" })).rejects.toThrow(
      "session not found",
    );
  });
});
