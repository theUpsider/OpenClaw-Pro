import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { runExclusiveSessionStoreWrite } from "../config/sessions/store-writer.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { getCurrentSessionControllerOwner as currentOwner } from "../sessions/session-controller.context.js";
import * as controllerDiagnostics from "../sessions/session-controller.diagnostics.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import {
  agentCommand,
  agentCommandFromGatewayIngress,
  GATEWAY_INGRESS_ARGS,
  compactionTestRuntime as runtime,
  compactionTestState as state,
  makeCompactionResult,
  registerAgentCommandCompactionTestHooks,
  requireCompactionStorePath,
} from "./agent-command.compaction.test-support.js";

afterEach(() => clearRuntimeConfigSnapshot());

registerAgentCommandCompactionTestHooks();

beforeEach(() => setRuntimeConfigSnapshot(expectDefined(state.cfg, "compaction fixture config")));

type Owner = NonNullable<ReturnType<typeof currentOwner>>;
const identity = { sessionId: "outer", sessionKey: "agent:main:explicit:outer" };
const commandOptions = { ...identity, message: "test" };
const result = (sessionId: string) =>
  makeCompactionResult({ sessionId, text: "done", runner: "embedded" });

async function withCommandTarget(run: (owner: Owner) => Promise<void>) {
  const target = { ...identity, agentId: "main", storePath: requireCompactionStorePath() };
  await runtime.replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: Date.now() });
  return withSessionTurn(target, (operation) =>
    run(expectDefined(operation, "outer command owner")),
  );
}

it.each(["owned", "detached"] as const)("scopes %s command identity", async (ownership) => {
  const reportedId = "reported";
  const onSessionIdChanged = vi.fn();

  await withCommandTarget(async (outer) => {
    state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
      expect(currentOwner()).toBe(ownership === "owned" ? outer : undefined);
      params.opts.onSessionIdChanged?.(reportedId);
      return result(params.sessionId);
    });

    await agentCommand({
      ...commandOptions,
      ...(ownership === "detached" ? { sessionEffects: "internal" as const } : {}),
      onSessionIdChanged,
    });

    expect(state.runAgentAttemptMock).toHaveBeenCalledOnce();
    expect(onSessionIdChanged).toHaveBeenCalledExactlyOnceWith(reportedId);
    expect(currentOwner()).toBe(outer);
    expect(outer.sessionId).toBe(ownership === "owned" ? reportedId : identity.sessionId);
    expect(outer.hasOwnedSessionId(reportedId)).toBe(ownership === "owned");
    expect(outer).toMatchObject({ abortSignal: { aborted: false }, result: null });
  });
});

it.each(["revoked while queued", "revoked after starting"] as const)(
  "checks ingress authority at turn admission (%s)",
  async (scenario) => {
    const queued = createDeferred();
    const revoked = new Error("Node pairing removed");
    let sourceCurrent = true;
    const assertTurnAdmissionCurrent = vi.fn(() => {
      if (!sourceCurrent) {
        throw revoked;
      }
    });
    const claimLog = vi.spyOn(controllerDiagnostics, "logSessionControllerSourceClaim");
    claimLog.mockImplementation((input, status) => {
      if (status === "waiting" && input.mailbox.key === identity.sessionKey) {
        queued.resolve();
      }
    });
    state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
      sourceCurrent = false;
      return result(params.sessionId);
    });
    let command: Promise<unknown> | undefined;
    try {
      await withCommandTarget(async () => {
        const opts = {
          ...commandOptions,
          allowModelOverride: false,
          assertTurnAdmissionCurrent,
        };
        command = runInDetachedAsyncContext(() =>
          agentCommandFromGatewayIngress(opts, ...GATEWAY_INGRESS_ARGS),
        );
        void command.catch(() => {});
        await awaitGateBeforeSettlement(queued.promise, command, "Ingress did not queue");
        expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
        expect(assertTurnAdmissionCurrent).not.toHaveBeenCalled();
        if (scenario === "revoked while queued") {
          sourceCurrent = false;
        }
      });
      if (scenario === "revoked while queued") {
        await expect(command).rejects.toBe(revoked);
        expect(state.runMemoryFlushIfNeededMock).not.toHaveBeenCalled();
        expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
      } else {
        await expect(command).resolves.toBeDefined();
        expect(state.runAgentAttemptMock).toHaveBeenCalledOnce();
      }
      expect(assertTurnAdmissionCurrent).toHaveBeenCalledOnce();
    } finally {
      claimLog.mockRestore();
      await command?.catch(() => {});
    }
  },
);

it("starts a command while a different session holds its store writer", async ({ signal }) => {
  await withCommandTarget(async () => {
    const entered = createDeferred();
    const release = createDeferred();
    const writer = runExclusiveSessionStoreWrite(
      requireCompactionStorePath(),
      async () => {
        entered.resolve();
        await release.promise;
      },
      { identities: ["agent:main:other"] },
    );
    await entered.promise;
    state.runAgentAttemptMock.mockResolvedValueOnce(result(identity.sessionId));
    const command = agentCommand(commandOptions);
    try {
      await withinTest(command, signal);
      expect(state.runAgentAttemptMock).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await Promise.allSettled([writer, command]);
    }
  });
});

it("cancels a nested command without aborting its outer turn", async () => {
  const caller = new AbortController();
  const reason = new Error("nested command cancelled");
  const entered = createDeferred();
  const release = createDeferred();
  let attemptSignal: AbortSignal | undefined;

  await withCommandTarget(async (outer) => {
    state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
      expect(currentOwner()).toBe(outer);
      attemptSignal = params.opts.abortSignal;
      entered.resolve();
      await release.promise;
      attemptSignal?.throwIfAborted();
      return result(params.sessionId);
    });
    const command = agentCommand({ ...commandOptions, abortSignal: caller.signal });
    const outcome = command.catch((error: unknown) => error);
    try {
      await awaitGateBeforeSettlement(entered.promise, command, "Runtime did not start");
      caller.abort(reason);
      expect(attemptSignal?.aborted).toBe(true);
      expect(attemptSignal?.reason).toBe(reason);
      expect(outer).toMatchObject({ abortSignal: { aborted: false }, result: null });
      release.resolve();
      expect(await outcome).toBe(reason);
      expect(currentOwner()).toBe(outer);
      expect(outer).toMatchObject({ abortSignal: { aborted: false }, result: null });
    } finally {
      caller.abort(reason);
      release.resolve();
      await outcome;
    }
  });
});

const SEMANTIC_STALL_SESSION_ID = "semantic-stall-producer";
const SEMANTIC_STALL_SESSION_KEY = `agent:main:explicit:${SEMANTIC_STALL_SESSION_ID}`;

function semanticStallLifecycleEvents() {
  return state.emitAgentEventMock.mock.calls
    .map(([event]) => event as { stream?: string; data?: Record<string, unknown> })
    .filter((event) => event.stream === "lifecycle");
}

function makeSemanticStallAttemptResult(sessionId: string, extraMeta: Record<string, unknown>) {
  return {
    payloads: [],
    meta: {
      durationMs: 1,
      ...extraMeta,
      executionTrace: {
        runner: "embedded" as const,
        fallbackUsed: false,
        winnerProvider: "openai",
        winnerModel: "gpt-5.5",
      },
      agentMeta: { sessionId, provider: "openai", model: "gpt-5.5" },
    },
  };
}

async function runSemanticStallProducer(
  endAttempt: (params: {
    sessionId: string;
    abortReason: unknown;
  }) => Promise<ReturnType<typeof makeSemanticStallAttemptResult>>,
) {
  await runtime.replaceSessionEntry(
    {
      sessionKey: SEMANTIC_STALL_SESSION_KEY,
      agentId: "main",
      storePath: requireCompactionStorePath(),
    },
    { sessionId: SEMANTIC_STALL_SESSION_ID, updatedAt: Date.now() },
  );
  const entered = createDeferred<Owner>();
  state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
    const operation = expectDefined(currentOwner(), "reply operation");
    entered.resolve(operation);
    await new Promise<void>((resolve) => {
      params.opts.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return await endAttempt({
      sessionId: params.sessionId,
      abortReason: params.opts.abortSignal?.reason,
    });
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  const command = agentCommand({
    message: "run until the watchdog stops it",
    sessionId: SEMANTIC_STALL_SESSION_ID,
    sessionKey: SEMANTIC_STALL_SESSION_KEY,
  });
  const outcome = command.then(
    (value) => ({ kind: "resolved" as const, value }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  );
  try {
    const operation = await awaitGateBeforeSettlement(
      entered.promise,
      command,
      "Embedded attempt did not start",
    );
    vi.setSystemTime(operation.watchdog.snapshot().semanticDeadlineAtMs);
    await operation.watchdog.tick();
    expect(operation.result).toEqual({ kind: "failed", code: "run_stalled" });
    expect(operation.recoveryClassification).toBe("semantic_stall");
    return await outcome;
  } finally {
    vi.useRealTimers();
  }
}

it("classifies a semantic watchdog stall when the embedded producer returns cleanly", async () => {
  const settled = await runSemanticStallProducer(async ({ sessionId }) =>
    makeSemanticStallAttemptResult(sessionId, {
      aborted: true,
      stopReason: "aborted",
      recoveryClassification: "semantic_stall",
    }),
  );
  expect(settled.kind).toBe("resolved");
  const terminal = semanticStallLifecycleEvents().find(
    (event) =>
      event.data?.phase === "end" ||
      event.data?.phase === "finishing" ||
      event.data?.phase === "error",
  );
  expect(terminal?.data).toMatchObject({
    aborted: true,
    stopReason: "aborted",
    recoveryClassification: "semantic_stall",
  });
});

it("classifies a semantic watchdog stall when the embedded producer throws its abort error", async () => {
  const settled = await runSemanticStallProducer(async ({ abortReason }) => {
    const error = new Error(
      abortReason instanceof Error ? abortReason.message : "Reply operation stalled",
    );
    error.name = "AbortError";
    throw error;
  });
  expect(settled.kind).toBe("rejected");
  const errorEvent = semanticStallLifecycleEvents().find((event) => event.data?.phase === "error");
  expect(errorEvent?.data).toMatchObject({ recoveryClassification: "semantic_stall" });
});

it("derives semantic stall classification from the reply operation on a clean return", async () => {
  const settled = await runSemanticStallProducer(async ({ sessionId }) =>
    makeSemanticStallAttemptResult(sessionId, { aborted: true, stopReason: "aborted" }),
  );
  expect(settled.kind).toBe("resolved");
  const terminal = semanticStallLifecycleEvents().find(
    (event) =>
      event.data?.phase === "end" ||
      event.data?.phase === "finishing" ||
      event.data?.phase === "error",
  );
  expect(terminal?.data).toMatchObject({ recoveryClassification: "semantic_stall" });
});
