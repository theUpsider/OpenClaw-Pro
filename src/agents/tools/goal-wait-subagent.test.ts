// The wait belongs to the session that owns the goal and can be woken. A one-shot
// run (hidden subagent or cron run) settles with its result, so it must be refused
// before any wait state is written; a visible spawned session that owns its own goal
// may wait.
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelGoalWaitTimer,
  disposeGoalWaitTimers,
  peekGoalWaitTimer,
} from "../../auto-reply/reply/goal-wait.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { GOAL_WAIT_ONESHOT_REFUSAL, createGoalWaitTool } from "./goal-tools.js";

const tempDirs = useSessionStoreTempDirs(
  (cleanup) => afterAll(cleanup),
  "openclaw-goal-wait-subagent-",
);
afterAll(() => disposeGoalWaitTimers());

// A session that still holds an active conversation binding is the one case the
// dispatcher can start a later turn in even though its key is a subagent
// envelope: the binding lookup is the dispatcher's own source for that fact.
const bindingState = vi.hoisted(() => ({ active: new Set<string>() }));
vi.mock("../../infra/outbound/session-binding-service.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infra/outbound/session-binding-service.js")>();
  return {
    ...actual,
    listSessionBindingsBySessionAsync: async (sessionKey: string) =>
      bindingState.active.has(sessionKey)
        ? ([{ status: "active" }] as Awaited<
            ReturnType<typeof actual.listSessionBindingsBySessionAsync>
          >)
        : [],
  };
});

function makeGoal(overrides: Partial<NonNullable<SessionEntry["goal"]>> = {}) {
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

function scope(sessionKey: string, entry: Partial<SessionEntry> = {}) {
  const template = path.join(tempDirs.make(), "{agentId}", "sessions.json");
  const agentId = sessionKey.split(":")[1]!;
  const storePath = resolveSessionStorePathCore(template, { agentId });
  const seed = () =>
    upsertSessionEntryCore({ storePath, sessionKey }, {
      sessionId: `sess-${agentId}`,
      createdAt: 1,
      updatedAt: 1,
      totalTokens: 10,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      ...entry,
    } as SessionEntry);
  const config = {
    session: { store: template },
    agents: { defaults: { experimental: { goalWait: true } } },
  } as OpenClawConfig;
  return {
    sessionKey,
    storePath,
    seed,
    config,
    tool: () =>
      createGoalWaitTool({
        agentSessionKey: sessionKey,
        runSessionKey: sessionKey,
        sessionAgentId: agentId,
        config,
      }),
    readGoal: () => loadSessionEntry({ storePath, sessionKey })?.goal,
  };
}

beforeEach(() => disposeGoalWaitTimers());

describe("goal_wait in spawned sessions", () => {
  it("refuses a hidden one-shot subagent run and writes no wait or timer", async () => {
    const s = scope("agent:ops:subagent:child-1", { goal: makeGoal() });
    await s.seed();
    const result = await s.tool().execute("call-oneshot", {
      seconds: 60,
      reason: "waiting for CI",
    });

    expect(result.details).toMatchObject({
      status: "error",
      code: "goal-wait-oneshot-run",
      error: GOAL_WAIT_ONESHOT_REFUSAL,
    });
    expect((result.details as { error: string }).error).toContain("cannot be woken");
    expect((result.details as { error: string }).error).toContain(
      "report the external condition to the session that owns the goal",
    );
    // No state change: the goal stays active, no wait exists, no timer is armed.
    expect(s.readGoal()).toMatchObject({ id: "goal-1", status: "active" });
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("refuses the same one-shot run when it has no goal at all", async () => {
    const s = scope("agent:ops:subagent:child-no-goal");
    await s.seed();
    const result = await s.tool().execute("call-oneshot-missing-goal", {
      seconds: 60,
      reason: "waiting for CI",
    });

    expect(result.details).toMatchObject({ status: "error", code: "goal-wait-oneshot-run" });
    expect(s.readGoal()).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("refuses a cron run that owns an active goal", async () => {
    const s = scope("agent:ops:cron:backup:run:abc123", { goal: makeGoal() });
    await s.seed();
    const result = await s.tool().execute("call-cron", { seconds: 60, reason: "waiting for CI" });

    expect(result.details).toMatchObject({
      status: "error",
      code: "goal-wait-oneshot-run",
      error: GOAL_WAIT_ONESHOT_REFUSAL,
    });
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("arms exactly one timer for a visible spawned session that owns an active goal", async () => {
    const s = scope("agent:ops:dashboard:spawned-task", {
      createdVia: "spawn",
      spawnedBy: "agent:ops:main",
      spawnDepth: 1,
      goal: makeGoal(),
    });
    await s.seed();
    const result = await s.tool().execute("call-visible", {
      seconds: 900,
      reason: "waiting for the deploy",
      expect: "deploy finished",
    });

    expect(result.details).toMatchObject({ status: "waiting", reason: "waiting for the deploy" });
    const stored = s.readGoal()?.wait;
    expect(stored?.reason).toBe("waiting for the deploy");
    // Exactly one armed timer: removing it succeeds once and then finds nothing.
    expect(peekGoalWaitTimer(s.sessionKey)).toBe(stored?.untilMs);
    expect(cancelGoalWaitTimer(s.sessionKey)).toBe(true);
    expect(cancelGoalWaitTimer(s.sessionKey)).toBe(false);
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("stores the wait for a bound subagent session that owns an active goal", async () => {
    // A thread-bound child keeps its subagent key but holds an active binding, so
    // the dispatcher can start a later turn there: the wait belongs to it.
    const s = scope("agent:ops:subagent:child-bound", { goal: makeGoal() });
    await s.seed();
    bindingState.active.add(s.sessionKey);
    try {
      const result = await s.tool().execute("call-bound", {
        seconds: 900,
        reason: "waiting for the deploy",
      });
      expect(result.details).toMatchObject({
        status: "waiting",
        reason: "waiting for the deploy",
      });
      const stored = s.readGoal()?.wait;
      expect(stored?.reason).toBe("waiting for the deploy");
      expect(peekGoalWaitTimer(s.sessionKey)).toBe(stored?.untilMs);
      expect(cancelGoalWaitTimer(s.sessionKey)).toBe(true);
      expect(cancelGoalWaitTimer(s.sessionKey)).toBe(false);
    } finally {
      bindingState.active.delete(s.sessionKey);
    }
  });
});
