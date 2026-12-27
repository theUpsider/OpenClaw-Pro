import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { workerTurnRuntimeLeaseOptions } from "../../gateway/worker-environments/worker-turn-model.js";
import { assertSupportedTurn } from "../../gateway/worker-environments/worker-turn-payload.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { registerAgentHarness } from "../harness/registry.js";
import { installSessionPlacementAdmissionProvider } from "../session-placement-admission.js";
import { resolveEffectiveAgentRuntime } from "../thinking-runtime.js";
import { runEmbeddedAgentEntry, setupRunEntryTestState } from "./run-entry.test-harness.js";
import {
  createDirectHarness,
  initialAttemptOptions,
  makeResult,
} from "./run-entry.test-support.js";

const openaiManifest = JSON.parse(
  readFileSync(new URL("../../../extensions/openai/openclaw.plugin.json", import.meta.url), "utf8"),
) as { modelCatalog: { providers: { openai: { models: Array<{ id: string }> } } } };
const OPENAI_DEVICE_MODEL =
  openaiManifest.modelCatalog.providers.openai.models.find((model) =>
    model.id.startsWith("gpt-6.3-"),
  )?.id ?? "";
if (!OPENAI_DEVICE_MODEL) {
  throw new Error("OpenAI device model fixture is missing");
}

const state = setupRunEntryTestState();
const sessionIdentity = { agentId: "main", sessionId: "session-1", sessionKey: "agent:main:chat" };

function installPlacement<TResolve extends () => Promise<string | undefined>>(
  resolveRuntimeOverride: TResolve,
  worker = false,
  executionMode?:
    | "worker-turn"
    | "remote-exec"
    | (() => Promise<"worker-turn" | "remote-exec" | undefined>),
) {
  const provider = {
    assertCompactionSuccessorAllowed: () => {},
    resolveRuntimeOverride,
    ...(executionMode
      ? {
          resolvePlacementExecutionMode: async () =>
            typeof executionMode === "function" ? await executionMode() : executionMode,
        }
      : {}),
    ...(worker ? { usesWorkerInference: async () => true } : {}),
    executeLocalTurn: async <T>(_claim: unknown, run: () => Promise<T>) => run(),
    executeTurn: vi.fn(),
  };
  onTestFinished(installSessionPlacementAdmissionProvider(provider));
  return provider;
}

function resetEmptyAgentHarnessRegistry(label: string) {
  const originalRegistry = getActivePluginRegistry();
  setActivePluginRegistry(createEmptyPluginRegistry(), label, "default");
  onTestFinished(() => {
    if (originalRegistry) {
      setActivePluginRegistry(originalRegistry, `${label}-restore`, "default");
      return;
    }
    resetPluginRuntimeStateForTest();
  });
}

function registerRemoteExecHarness(id: string) {
  registerAgentHarness({
    id,
    label: id,
    cloudPlacement: {
      mode: "remote-exec",
      devicePlacement: {
        requiredNodeCommands: ["codex.exec-server.stdio.v1"],
        consumesWorkerSlot: false,
      },
    },
    supports: (context: { provider?: string }) =>
      context.provider === "openai" || context.provider === "codex"
        ? { supported: true }
        : { supported: false, reason: "provider is not supported by codex" },
    async runAttempt() {
      throw new Error("unused");
    },
  });
}

function installCodexRemoteExecHarness() {
  resetEmptyAgentHarnessRegistry("dev-run-1216");
  registerRemoteExecHarness("codex");
}

function createCodexSessionHarness() {
  const harness = createDirectHarness("/tmp/workspace");
  return {
    ...harness,
    resolveRuntimeOverride: (provider: string) => (provider === "openai" ? "codex" : undefined),
  };
}

function createExplicitOpenclawSessionHarness() {
  const harness = createDirectHarness("/tmp/workspace");
  return {
    ...harness,
    resolveRuntimeOverride: (provider: string) => (provider === "openai" ? "openclaw" : undefined),
  };
}

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => clearRuntimeConfigSnapshot());

describe("runEmbeddedAgentEntry worker placement", () => {
  it.each(["cancellation", "lifecycle rotation"] as const)(
    "rejects %s while preparing the placement runtime",
    async (change) => {
      const started = createDeferred();
      const runtime = createDeferred<string | undefined>();
      installPlacement(async () => {
        started.resolve();
        return runtime.promise;
      });
      const abort = new AbortController();
      const runCandidate = vi.fn(async () => makeResult({ provider: "primary", model: "model" }));
      const entry = runEmbeddedAgentEntry({
        selection: { cfg: {}, provider: "primary", model: "model" },
        identity: { ...sessionIdentity, runId: "run-placement-preparation" },
        harness: createDirectHarness(),
        behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
        sessionOverride: { kind: "preserve" },
        abortSignal: abort.signal,
        runCandidate,
      });
      const settled = entry.catch((error: unknown) => error);
      try {
        await awaitGateBeforeSettlement(
          started.promise,
          entry,
          "entry bypassed placement selection",
        );
        if (change === "cancellation") {
          abort.abort(new Error("runtime preparation cancelled"));
        } else {
          rotateAgentEventLifecycleGeneration();
        }
        runtime.resolve("openclaw");
        await expect(entry).rejects.toThrow();
        expect(runCandidate).not.toHaveBeenCalled();
        expect(state.ensureSelectedAgentHarnessPlugin).not.toHaveBeenCalled();
      } finally {
        runtime.resolve(undefined);
        await settled;
      }
    },
  );

  it("keeps implicit OpenAI on a device worker admitted after candidate preparation", () => {
    const turn = {
      ...sessionIdentity,
      sessionFile: "/tmp/worker-device.sqlite",
      workspaceDir: "/tmp/workspace",
      runId: "run-worker-device",
      prompt: "Continue",
      timeoutMs: 1_000,
      provider: "openai",
      model: OPENAI_DEVICE_MODEL,
      thinkLevel: "high" as const,
    };
    const error = "Cloud worker turns require the OpenClaw runtime, not codex";
    expect(
      resolveEffectiveAgentRuntime({ cfg: {}, provider: turn.provider, modelId: turn.model }),
    ).toBe("codex");
    expect(() => assertSupportedTurn(turn, "other")).toThrow(error);
    const config = {
      agents: {
        defaults: {
          models: { [`${turn.provider}/${turn.model}`]: { agentRuntime: { id: "codex" } } },
        },
      },
    };
    expect(() => assertSupportedTurn({ ...turn, config }, "device")).toThrow(error);
    expect(() =>
      assertSupportedTurn({ ...turn, agentHarnessRuntimeOverride: "codex" }, "device"),
    ).toThrow(error);
    const lease = workerTurnRuntimeLeaseOptions(turn, "device");
    expect(
      lease.deriveRuntimePluginSelections?.({
        config: {},
        metadataSnapshot: createEmptyPluginMetadataSnapshot(turn.workspaceDir),
      }),
    ).toEqual([{ provider: turn.provider, modelId: turn.model, runtime: "openclaw" }]);
    expect(assertSupportedTurn(turn, "device")).toEqual({
      provider: turn.provider,
      model: turn.model,
    });
    expect(
      assertSupportedTurn({ ...turn, agentHarnessRuntimeOverride: "openclaw" }, "device"),
    ).toEqual({ provider: turn.provider, model: turn.model });
  });

  it(`keeps an explicit codex remote-exec candidate for openai/${OPENAI_DEVICE_MODEL}`, async () => {
    installCodexRemoteExecHarness();
    installPlacement(
      vi.fn(async () => undefined),
      false,
      "remote-exec",
    );
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
        ...initialAttemptOptions(params),
      });
      return {
        outcome: "completed",
        result,
        provider: "openai",
        model: OPENAI_DEVICE_MODEL,
        attempts: [],
      };
    });
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-codex" },
      harness: createCodexSessionHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, options) => {
        expect(options.agentHarnessRuntimeOverride).toBe("codex");
        return makeResult({ provider, model });
      },
    });
    await expect(entry).resolves.toMatchObject({ model: OPENAI_DEVICE_MODEL });
  });

  it(`keeps an explicit openclaw worker-turn candidate for openai/${OPENAI_DEVICE_MODEL}`, async () => {
    installPlacement(
      vi.fn(async () => "openclaw"),
      false,
      "worker-turn",
    );
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
        ...initialAttemptOptions(params),
      });
      return {
        outcome: "completed",
        result,
        provider: "openai",
        model: OPENAI_DEVICE_MODEL,
        attempts: [],
      };
    });
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-openclaw" },
      harness: createExplicitOpenclawSessionHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, options) => {
        expect(options.agentHarnessRuntimeOverride).toBe("openclaw");
        return makeResult({ provider, model });
      },
    });
    await expect(entry).resolves.toMatchObject({ model: OPENAI_DEVICE_MODEL });
  });

  it("admits explicit codex remote-exec once preparation registers its harness plugin", async () => {
    resetEmptyAgentHarnessRegistry("dev-run-codex-prepared");
    installPlacement(
      vi.fn(async () => undefined),
      false,
      "remote-exec",
    );
    state.ensureSelectedAgentHarnessPlugin.mockImplementation(async () => {
      registerRemoteExecHarness("codex");
    });
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
        ...initialAttemptOptions(params),
      });
      return {
        outcome: "completed",
        result,
        provider: "openai",
        model: OPENAI_DEVICE_MODEL,
        attempts: [],
      };
    });
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-codex-prepared" },
      harness: createCodexSessionHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, options) => {
        expect(options.agentHarnessRuntimeOverride).toBe("codex");
        return makeResult({ provider, model });
      },
    });
    await expect(entry).resolves.toMatchObject({ model: OPENAI_DEVICE_MODEL });
  });

  it("rejects remote dispatch when explicit codex remains unregistered after preparation", async () => {
    resetEmptyAgentHarnessRegistry("dev-run-codex-unregistered");
    installPlacement(
      vi.fn(async () => undefined),
      false,
      "remote-exec",
    );
    const runCandidate = vi.fn(async (provider: string, model: string) =>
      makeResult({ provider, model }),
    );
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-codex-unregistered" },
      harness: createCodexSessionHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate,
    });
    await expect(entry).rejects.toThrow(/remote-exec worker.*codex/);
    expect(runCandidate).not.toHaveBeenCalled();
  });

  it.each([new Error("plugin preparation failed"), undefined])(
    "rejects remote dispatch when candidate harness preparation fails",
    async (error) => {
      installCodexRemoteExecHarness();
      installPlacement(
        vi.fn(async () => undefined),
        false,
        "remote-exec",
      );
      state.ensureSelectedAgentHarnessPlugin.mockRejectedValueOnce(error);
      state.runWithModelFallback.mockImplementationOnce(async (params) => {
        const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
          ...initialAttemptOptions(params),
        });
        return {
          outcome: "completed",
          result,
          provider: "openai",
          model: OPENAI_DEVICE_MODEL,
          attempts: [],
        };
      });
      const runCandidate = vi.fn(async (provider: string, model: string) =>
        makeResult({ provider, model }),
      );
      const entry = runEmbeddedAgentEntry({
        selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
        identity: { ...sessionIdentity, runId: "run-device-prepare-failed" },
        harness: createCodexSessionHarness(),
        behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
        sessionOverride: { kind: "preserve" },
        runCandidate,
      });
      await expect(entry).rejects.toThrow(/remote-exec worker.*candidate preparation failed/);
      expect(runCandidate).not.toHaveBeenCalled();
    },
  );

  it("uses a compatible placement runtime refreshed after harness preparation", async () => {
    installCodexRemoteExecHarness();
    registerRemoteExecHarness("codex-alt");
    let runtimeReads = 0;
    installPlacement(
      vi.fn(async () => (++runtimeReads >= 3 ? "codex-alt" : "codex")),
      false,
      "remote-exec",
    );
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
        ...initialAttemptOptions(params),
      });
      return {
        outcome: "completed",
        result,
        provider: "openai",
        model: OPENAI_DEVICE_MODEL,
        attempts: [],
      };
    });
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-runtime-changed" },
      harness: createDirectHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, options) => {
        expect(options.agentHarnessRuntimeOverride).toBe("codex-alt");
        return makeResult({ provider, model });
      },
    });
    await expect(entry).resolves.toMatchObject({
      outcome: "completed",
      model: OPENAI_DEVICE_MODEL,
    });
  });

  it("rejects remote dispatch when placement runtime changes to an incompatible runtime", async () => {
    installCodexRemoteExecHarness();
    let runtimeReads = 0;
    installPlacement(
      vi.fn(async () => (++runtimeReads >= 3 ? "openclaw" : "codex")),
      false,
      "remote-exec",
    );
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
        ...initialAttemptOptions(params),
      });
      return {
        outcome: "completed",
        result,
        provider: "openai",
        model: OPENAI_DEVICE_MODEL,
        attempts: [],
      };
    });
    const runCandidate = vi.fn(async (provider: string, model: string) =>
      makeResult({ provider, model }),
    );
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-runtime-incompatible" },
      harness: createDirectHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate,
    });
    await expect(entry).rejects.toThrow(/remote-exec worker.*openclaw/);
    expect(runCandidate).not.toHaveBeenCalled();
  });

  it("rechecks placement mode before dispatch and rejects an incompatible queued candidate", async () => {
    let placementReads = 0;
    installPlacement(
      vi.fn(async () => undefined),
      false,
      async () => (++placementReads >= 2 ? "remote-exec" : undefined),
    );
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
        ...initialAttemptOptions(params),
      });
      return {
        outcome: "completed",
        result,
        provider: "openai",
        model: OPENAI_DEVICE_MODEL,
        attempts: [],
      };
    });
    const runCandidate = vi.fn(async (provider: string, model: string) =>
      makeResult({ provider, model }),
    );
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-queued" },
      harness: createExplicitOpenclawSessionHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate,
    });
    await expect(entry).rejects.toThrow(/remote-exec worker/);
    expect(runCandidate).not.toHaveBeenCalled();
  });

  it("rejects a candidate whose placement switches to remote-exec while it is being planned", async () => {
    let switched = false;
    installPlacement(
      vi.fn(async () => undefined),
      false,
      async () => (switched ? "remote-exec" : undefined),
    );
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
        ...initialAttemptOptions(params),
      });
      return {
        outcome: "completed",
        result,
        provider: "openai",
        model: OPENAI_DEVICE_MODEL,
        attempts: [],
      };
    });
    const loadCatalog = vi.fn(async () => {
      switched = true;
      return [];
    });
    const runCandidate = vi.fn(async (provider: string, model: string) =>
      makeResult({ provider, model }),
    );
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-planned" },
      harness: createExplicitOpenclawSessionHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      thinking: { loadCatalog },
      runCandidate,
    });
    await expect(entry).rejects.toThrow(/remote-exec worker/);
    expect(loadCatalog).toHaveBeenCalled();
    expect(runCandidate).not.toHaveBeenCalled();
  });

  it("fails instead of running an incompatible fallback locally on a remote-exec placement", async () => {
    installCodexRemoteExecHarness();
    installPlacement(
      vi.fn(async () => undefined),
      false,
      "remote-exec",
    );
    const runCandidate = vi.fn(async (provider: string, model: string) =>
      makeResult({ provider, model, classification: "empty" as const }),
    );
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-fallback" },
      harness: createCodexSessionHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate,
    });
    await expect(entry).rejects.toThrow(/remote-exec worker.*fallback-provider\/fallback-model/);
    expect(runCandidate).toHaveBeenCalledTimes(1);
  });

  it("rejects an incompatible required-profile runtime before planning the candidate", async () => {
    const models = { "primary-provider/primary-model": { agentRuntime: { id: "openclaw" } } };
    const cfg: OpenClawConfig = {
      agents: { defaults: { models } },
      cloudWorkers: { requiredProfile: "cloud-a", profiles: {} },
    };
    setRuntimeConfigSnapshot(cfg);
    const placement = installPlacement(
      vi.fn(async () => undefined),
      false,
      "remote-exec",
    );
    Object.assign(placement, {
      withRequiredSession: async <T>(
        _identity: unknown,
        task: (assertPlacementCurrent: () => void) => Promise<T>,
      ) => await task(() => {}),
    });
    const loadCatalog = vi.fn(async () => []);
    const runCandidate = vi.fn(async (provider: string, model: string) =>
      makeResult({ provider, model }),
    );
    const entry = runEmbeddedAgentEntry({
      selection: { cfg, provider: "primary-provider", model: "primary-model" },
      identity: { ...sessionIdentity, runId: "run-required-profile" },
      harness: createDirectHarness("/tmp/workspace"),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      thinking: { loadCatalog },
      runCandidate,
    });
    await expect(entry).rejects.toThrow(/remote-exec worker/);
    expect(loadCatalog).not.toHaveBeenCalled();
    expect(runCandidate).not.toHaveBeenCalled();
  });

  it.each(["implicit", "session", "configured"] as const)(
    "keeps worker fallback preparation and execution on its placement runtime (%s selection)",
    async (selection) => {
      const requestedRuntime = selection === "session" ? "codex" : undefined;
      const models = { "primary-provider/primary-model": { agentRuntime: { id: "codex" } } };
      const cfg: OpenClawConfig =
        selection === "configured" ? { agents: { defaults: { models } } } : {};
      setRuntimeConfigSnapshot(cfg);
      const placement = installPlacement(
        vi.fn(async () => "openclaw"),
        true,
      );
      const entry = runEmbeddedAgentEntry({
        selection: { cfg, provider: "primary-provider", model: "primary-model" },
        identity: { ...sessionIdentity, runId: "run-worker-fallback" },
        harness: createDirectHarness("/tmp/workspace", requestedRuntime),
        behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
        sessionOverride: { kind: "preserve" },
        runCandidate: async (provider, model, options) => {
          assertSupportedTurn({
            sessionId: "session-1",
            sessionFile: "/tmp/worker-fallback.sqlite",
            workspaceDir: "/tmp/workspace",
            runId: "run-worker-fallback",
            prompt: "Continue",
            timeoutMs: 1_000,
            provider,
            model,
            agentHarnessRuntimeOverride:
              options.agentHarnessRuntimeOverride ??
              (selection === "implicit"
                ? options.isFallbackRetry
                  ? "codex"
                  : "openclaw"
                : undefined),
            config: cfg,
          });
          return makeResult({
            provider,
            model,
            ...(options.isFallbackRetry ? {} : { classification: "empty" as const }),
          });
        },
      });
      if (selection !== "implicit") {
        await expect(entry).rejects.toThrow(
          "Cloud worker turns require the OpenClaw runtime, not codex",
        );
      } else {
        await expect(entry).resolves.toMatchObject({
          outcome: "completed",
          model: "fallback-model",
        });
        expect(placement.resolveRuntimeOverride).toHaveBeenCalledTimes(5);
      }
      for (const [prepared] of state.ensureSelectedAgentHarnessPlugin.mock.calls) {
        if (selection !== "configured") {
          expect(prepared).toMatchObject({
            agentHarnessRuntimeOverride: requestedRuntime ?? "openclaw",
          });
        }
      }
      for (const [fallback] of state.runWithModelFallback.mock.calls) {
        expect(fallback.skipAuthProfileRuntime).toBe(true);
      }
    },
  );

  it("selects the runtime from the placement state refreshed before dispatch", async () => {
    let runtimeReads = 0;
    installPlacement(
      vi.fn(async () => (++runtimeReads >= 2 ? "openclaw" : undefined)),
      true,
      "worker-turn",
    );
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
        ...initialAttemptOptions(params),
      });
      return {
        outcome: "completed",
        result,
        provider: "openai",
        model: OPENAI_DEVICE_MODEL,
        attempts: [],
      };
    });
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-runtime-refresh" },
      harness: createDirectHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, options) => {
        expect(options.agentHarnessRuntimeOverride).toBe("openclaw");
        return makeResult({ provider, model });
      },
    });
    await expect(entry).resolves.toMatchObject({
      outcome: "completed",
      model: OPENAI_DEVICE_MODEL,
    });
  });

  it("revalidates the effective runtime after harness preparation", async () => {
    const originalRegistry = getActivePluginRegistry();
    setActivePluginRegistry(createEmptyPluginRegistry(), "dev-run-late-harness", "default");
    onTestFinished(() => {
      if (originalRegistry) {
        setActivePluginRegistry(originalRegistry, "dev-run-late-harness-restore", "default");
        return;
      }
      resetPluginRuntimeStateForTest();
    });
    installPlacement(
      vi.fn(async () => undefined),
      false,
      "remote-exec",
    );
    state.ensureSelectedAgentHarnessPlugin.mockImplementation(async () => {
      registerAgentHarness({
        id: "late-harness",
        label: "late harness",
        supports: () => ({ supported: true }),
        async runAttempt() {
          throw new Error("unused");
        },
      });
    });
    state.runWithModelFallback.mockImplementationOnce(async (params) => {
      const result = await params.run("openai", OPENAI_DEVICE_MODEL, {
        ...initialAttemptOptions(params),
      });
      return {
        outcome: "completed",
        result,
        provider: "openai",
        model: OPENAI_DEVICE_MODEL,
        attempts: [],
      };
    });
    const runCandidate = vi.fn(async (provider: string, model: string) =>
      makeResult({ provider, model }),
    );
    const entry = runEmbeddedAgentEntry({
      selection: { cfg: {}, provider: "openai", model: OPENAI_DEVICE_MODEL },
      identity: { ...sessionIdentity, runId: "run-device-late-harness" },
      harness: createDirectHarness("/tmp/workspace", "late-harness"),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate,
    });
    await expect(entry).rejects.toThrow(/remote-exec worker.*late-harness/);
    expect(runCandidate).not.toHaveBeenCalled();
  });
});
