import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../../../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import * as gatewayCallRuntime from "../../../gateway/call.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import { settleSubagentRegistryPersistenceWork } from "./subagent-registry.persistence.test-support.js";

const dispatchMock = vi.hoisted(() =>
  vi.fn(
    async (_method: string, _params: Record<string, unknown>) =>
      ({ runId: "resume-run-1" }) as { runId?: string },
  ),
);
const announceSpy = vi.hoisted(() =>
  vi.fn(async (_params: unknown): Promise<"delivered" | "undelivered"> => "delivered"),
);
const runSubagentEndedHookMock = vi.fn(async (_eventValue?: unknown, _ctx?: unknown) => {});
const emitSessionLifecycleEventMock = vi.hoisted(() => vi.fn());
const removeInternalSessionEffectsSessionMock = vi.fn(async (_target?: unknown) => {});

let lifecycleHandler:
  | ((evt: { stream?: string; runId: string; data?: Record<string, unknown> }) => void)
  | undefined;

const sessionStore = vi.hoisted(
  () =>
    new Proxy<Record<string, { sessionId: string; lifecycleRevision: string; updatedAt: number }>>(
      {},
      {
        get(target, prop, receiver) {
          if (typeof prop !== "string" || prop in target) {
            return Reflect.get(target, prop, receiver);
          }
          return {
            sessionId: `sess-${prop}`,
            lifecycleRevision: `revision-${prop}`,
            updatedAt: 1,
          };
        },
      },
    ),
);

const gatewayCall = vi
  .spyOn(gatewayCallRuntime, "callGateway")
  .mockImplementation(async (request) => {
    if (request.method === "agent.wait") {
      return { status: "pending" };
    }
    return {};
  });
afterAll(() => gatewayCall.mockRestore());

vi.mock("../../../gateway/server-plugin-in-process-dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../gateway/server-plugin-in-process-dispatch.js")
  >()),
  dispatchGatewayMethodInProcess: dispatchMock,
}));

vi.mock("../../../infra/agent-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/agent-events.js")>()),
  getAgentEventLifecycleGeneration: () => "test-generation",
  isAgentEventLifecycleGenerationCurrent: (generation: string) => generation === "test-generation",
  registerAgentEventLifecycleRotationHandler: vi.fn(),
  onAgentEvent: vi.fn((handler: typeof lifecycleHandler) => {
    lifecycleHandler = handler;
    return () => {};
  }),
}));

vi.mock("../../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/config.js")>()),
  getRuntimeConfig: vi.fn(() => ({
    agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
  })),
}));

vi.mock("../../../config/sessions.js", async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import("../../../config/sessions.js")>()),
    loadSessionStore: vi.fn(() => sessionStore),
    resolveAgentIdFromSessionKey: (key: string) => {
      const match = key.match(/^agent:([^:]+)/);
      return match?.[1] ?? "main";
    },
    resolveMainSessionKey: () => "agent:main:main",
    resolveSessionStorePathCore: () => "/tmp/test-store",
    updateSessionStore: vi.fn(),
  };
});

vi.mock("../../../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/sessions/session-accessor.js")>()),
  listSessionEntriesReadOnly: () =>
    Object.entries(sessionStore).map(([sessionKey, entry]) => ({ sessionKey, entry })),
  loadSessionEntry: (scope: { sessionKey: string }) => sessionStore[scope.sessionKey],
  loadSessionEntryReadOnly: (scope: { sessionKey: string }) => sessionStore[scope.sessionKey],
  patchSessionEntryCore: async () => null,
}));

vi.mock("../../../config/sessions/session-entry-read-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../config/sessions/session-entry-read-runtime.js")
  >()),
  ...(await import("./subagent-registry.mock-state.test-support.js")).createSessionEntryReadMocks(
    sessionStore,
  ),
}));

vi.mock("../announce/subagent-announce-delivery.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../announce/subagent-announce-delivery.runtime.js")>()),
  loadSessionEntryByKey: async (sessionKey: string) => sessionStore[sessionKey],
}));

const noopContextEngine = {
  info: { id: "test-context-engine", name: "Test context engine" },
  ingest: async () => ({ ingested: false }),
  assemble: async () => ({ messages: [], estimatedTokens: 0 }),
  compact: async () => ({ ok: true, compacted: false }),
} satisfies ContextEngine;
vi.mock("../announce/subagent-announce.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../announce/subagent-announce.js")>()),
  captureSubagentCompletionReply: vi.fn(async () => undefined),
  runSubagentAnnounceFlow: announceSpy,
}));

vi.mock("../../../browser-lifecycle-cleanup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../browser-lifecycle-cleanup.js")>()),
  cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
}));

vi.mock("../../../context-engine/init.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../context-engine/init.js")>()),
  ensureContextEnginesInitialized: vi.fn(),
}));
vi.mock("../../../context-engine/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../context-engine/registry.js")>()),
  resolveContextEngine: vi.fn(async () => noopContextEngine),
}));
vi.mock("../../runtime-plugins.js", async (importOriginal) => {
  const { createEmptyPluginRegistry } = await import("../../../plugins/registry-empty.js");
  const loadRegistry = vi.fn<
    typeof import("../../runtime-plugins.js").loadAgentRuntimePluginRegistryHandle
  >(() => createEmptyPluginRegistry());
  return {
    ...(await importOriginal<typeof import("../../runtime-plugins.js")>()),
    loadAgentRuntimePluginRegistryHandle: loadRegistry,
    loadAgentRuntimePluginRegistryHandleAsync: async (...args: Parameters<typeof loadRegistry>) =>
      loadRegistry(...args),
  };
});

vi.mock("../../../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../plugins/hook-runner-global.js")>()),
  getGlobalHookRunner: vi.fn(() => ({
    hasHooks: (hookName: string) => hookName === "subagent_ended",
    runSubagentEnded: runSubagentEndedHookMock,
  })),
  getGlobalPluginRegistry: vi.fn(() => null),
  hasGlobalHooks: vi.fn((hookName: string) => hookName === "subagent_ended"),
  initializeGlobalHookRunner: vi.fn(),
  resetGlobalHookRunner: vi.fn(),
}));

vi.mock("../../../sessions/session-lifecycle-events.js", async (importOriginal) => {
  const { onSessionIdentityMutation } =
    await importOriginal<typeof import("../../../sessions/session-lifecycle-events.js")>();
  return {
    ...(await importOriginal<typeof import("../../../sessions/session-lifecycle-events.js")>()),
    emitSessionLifecycleEvent: emitSessionLifecycleEventMock,
    onSessionIdentityMutation,
  };
});

vi.mock("../../internal-session-effects.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../internal-session-effects.js")>()),
  removeInternalSessionEffectsSession: removeInternalSessionEffectsSessionMock,
}));

describe("subagent registry semantic stall continuation", () => {
  let mod: typeof import("./subagent-registry.test-helpers.js");
  type RegisterSubagentRunInput = Parameters<typeof mod.registerSubagentRun>[0];
  const MAIN_REQUESTER_SESSION_KEY = "agent:main:main";
  const MAIN_REQUESTER_DISPLAY_KEY = "main";

  beforeAll(async () => {
    mod = await import("./subagent-registry.test-helpers.js");
  });

  beforeEach(async () => {
    setRuntimeConfigSnapshot(getRuntimeConfig());
    vi.useRealTimers();
    for (const key of Object.keys(sessionStore)) {
      delete sessionStore[key];
    }
    lifecycleHandler = undefined;
    dispatchMock.mockReset();
    dispatchMock.mockResolvedValue({ runId: "resume-run-1" });
    announceSpy.mockReset();
    announceSpy.mockResolvedValue("delivered");
    runSubagentEndedHookMock.mockReset();
    runSubagentEndedHookMock.mockImplementation(async () => {});
    emitSessionLifecycleEventMock.mockReset();
    removeInternalSessionEffectsSessionMock.mockClear();
    await mod.resetSubagentRegistryForTests({ persist: false });
  });

  const registerRun = (
    params: {
      runId: string;
      childSessionKey: string;
      task: string;
    } & Partial<
      Pick<RegisterSubagentRunInput, "spawnMode" | "requesterOrigin" | "expectsCompletionMessage">
    >,
  ) => {
    sessionStore[params.childSessionKey] = {
      sessionId: `sess-${params.childSessionKey}`,
      lifecycleRevision: `revision-${params.childSessionKey}`,
      updatedAt: 1,
    };
    return mod.registerSubagentRun({
      runId: params.runId,
      childSessionKey: params.childSessionKey,
      childAgentId: "main",
      sessionEntry: sessionStore[params.childSessionKey],
      requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
      requesterDisplayKey: MAIN_REQUESTER_DISPLAY_KEY,
      task: params.task,
      cleanup: "keep",
      spawnMode: params.spawnMode ?? "run",
      expectsCompletionMessage: true,
    });
  };

  const listMainRuns = () => mod.listSubagentRunsForRequester(MAIN_REQUESTER_SESSION_KEY);

  const emitLifecycleEnd = (runId: string, data: Record<string, unknown> = {}) => {
    lifecycleHandler?.({
      stream: "lifecycle",
      runId,
      data: {
        phase: "end",
        terminalReply: { disposition: "visible", text: "final completion reply" },
        ...data,
      },
    });
  };

  const semanticStallEvent = {
    aborted: true,
    stopReason: "aborted",
    recoveryClassification: "semantic_stall",
  };

  afterEach(async () => {
    vi.useRealTimers();
    await settleSubagentRegistryPersistenceWork();
    announceSpy.mockReset();
    announceSpy.mockResolvedValue("delivered");
    runSubagentEndedHookMock.mockReset();
    runSubagentEndedHookMock.mockImplementation(async () => {});
    emitSessionLifecycleEventMock.mockReset();
    lifecycleHandler = undefined;
    removeInternalSessionEffectsSessionMock.mockClear();
    await mod.resetSubagentRegistryForTests({ persist: false });
    clearRuntimeConfigSnapshot();
  });

  it("starts exactly one continuation from the stored transcript and replaces the run", async () => {
    const settleRootWork = observeRootWork();
    try {
      await registerRun({
        runId: "run-stalled",
        childSessionKey: "agent:main:subagent:stalled",
        task: "finish the task",
      });
      emitLifecycleEnd("run-stalled", semanticStallEvent);
      await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));

      expect(dispatchMock).toHaveBeenCalledTimes(1);
      const [method, params] = dispatchMock.mock.calls[0]!;
      expect(method).toBe("agent");
      expect(params).toMatchObject({
        sessionKey: "agent:main:subagent:stalled",
        deliver: false,
        suppressPromptPersistence: true,
        inputProvenance: { kind: "internal_system", sourceTool: "stalled-turn-recovery" },
      });
      expect(String(params.message)).toContain("Continue the user's request from the transcript");
      expect(announceSpy).not.toHaveBeenCalled();

      const runs = listMainRuns();
      expect(runs).toHaveLength(1);
      const successor = expectDefined(runs[0], "continuation run");
      expect(successor.runId).toBe("resume-run-1");
      expect(successor.execution.status).toBe("running");
      expect(successor.semanticStallContinuationAttempted).toBe(true);
      expect(successor.task).toContain("Continue the user's request from the transcript");
    } finally {
      await settleRootWork();
    }
  });

  it("does not resume a second semantic stall and announces exactly one error", async () => {
    const settleRootWork = observeRootWork();
    try {
      await registerRun({
        runId: "run-stalled",
        childSessionKey: "agent:main:subagent:stalled-twice",
        task: "finish the task",
      });
      emitLifecycleEnd("run-stalled", semanticStallEvent);
      await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));
      expect(dispatchMock).toHaveBeenCalledTimes(1);

      dispatchMock.mockClear();
      emitLifecycleEnd("resume-run-1", semanticStallEvent);
      await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));

      expect(dispatchMock).not.toHaveBeenCalled();
      expect(announceSpy).toHaveBeenCalledTimes(1);
      const announce = announceSpy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(announce.childRunId).toBe("resume-run-1");
      expect(announce.outcome).toMatchObject({ status: "error" });
      expect(String((announce.outcome as { error?: string }).error)).toContain("progress");
    } finally {
      await settleRootWork();
    }
  });

  it.each([
    ["user stop", { aborted: true, stopReason: "aborted" }],
    [
      "execution deadline",
      { aborted: true, stopReason: "aborted", recoveryClassification: "execution_deadline" },
    ],
    ["rate limit", { aborted: true, stopReason: "aborted", staleExpiryReason: "rate_limited" }],
  ])("does not start a continuation for %s", async (_label, event) => {
    const settleRootWork = observeRootWork();
    try {
      await registerRun({
        runId: "run-not-stalled",
        childSessionKey: "agent:main:subagent:not-stalled",
        task: "finish the task",
      });
      emitLifecycleEnd("run-not-stalled", event);
      await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));

      expect(dispatchMock).not.toHaveBeenCalled();
      const runs = listMainRuns();
      expect(runs.some((run) => run.runId === "resume-run-1")).toBe(false);
    } finally {
      await settleRootWork();
    }
  });

  it("announces the normal error when the continuation run cannot start", async () => {
    const settleRootWork = observeRootWork();
    try {
      dispatchMock.mockResolvedValue({});
      await registerRun({
        runId: "run-stalled-start-fails",
        childSessionKey: "agent:main:subagent:start-fails",
        task: "finish the task",
      });
      emitLifecycleEnd("run-stalled-start-fails", semanticStallEvent);
      await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));

      expect(dispatchMock).toHaveBeenCalledTimes(1);
      expect(announceSpy).toHaveBeenCalledTimes(1);
      const announce = announceSpy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(announce.childRunId).toBe("run-stalled-start-fails");
      expect(announce.outcome).toMatchObject({ status: "error" });
      expect(String((announce.outcome as { error?: string }).error)).toContain("progress");
      const runs = listMainRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.semanticStallContinuationAttempted).toBe(true);
    } finally {
      await settleRootWork();
    }
  });
});
