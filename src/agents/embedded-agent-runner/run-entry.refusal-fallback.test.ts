import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resetFallbackSkipCacheForTest } from "../fallback-skip-cache.test-support.js";
import { runEmbeddedAgentEntry } from "./run-entry.js";
import {
  createDirectHarness,
  initialAttemptOptions,
  makeResult,
  type FallbackRunnerParams,
} from "./run-entry.test-support.js";
import type { EmbeddedAgentRunResult } from "./types.js";

const logInfo = vi.hoisted(() => vi.fn());
const logger = vi.hoisted(() => ({
  subsystem: "test",
  isEnabled: () => true,
  trace: () => {},
  debug: () => {},
  info: (...args: unknown[]) => logInfo(...args),
  warn: () => {},
  error: () => {},
  fatal: () => {},
  raw: () => {},
  child: () => logger,
}));
const runWithModelFallback = vi.hoisted(() => vi.fn<typeof runFallback>());

// mock-isolation: Drive fallback outcomes without invoking provider runtimes.
vi.mock("../model-fallback-runner.js", () => ({ runWithModelFallback }));
vi.mock("../harness/runtime-plugin.js", () => ({
  ensureSelectedAgentHarnessPlugin: vi.fn(async () => undefined),
}));
vi.mock("../harness/selection.js", () => ({
  selectAgentHarness: vi.fn(() => ({ id: "openclaw", contextEngineHostCapabilities: [] })),
}));
vi.mock("../../logging/subsystem.js", () => ({
  createSystemLogger: () => logger,
  createSubsystemLogger: () => logger,
}));

const REFUSAL_FALLBACK_CODE = "PROVIDER_REFUSAL_FALLBACK";
const primaryProvider = "anthropic";
const primaryModel = "claude-opus-5-5";

async function runFallback(params: FallbackRunnerParams) {
  const candidate = await params.run(params.provider, params.model, initialAttemptOptions(params));
  const classification = await params.classifyResult?.({
    result: candidate,
    provider: params.provider,
    model: params.model,
    attempt: 1,
    total: 1,
  });
  return {
    outcome: classification ? ("exhausted" as const) : ("completed" as const),
    result: candidate,
    provider: params.provider,
    model: params.model,
    attempts: [],
  };
}

function makeRefusalResult(
  provider: string,
  model: string,
  category = "bio",
): EmbeddedAgentRunResult {
  const result = makeResult({ provider, model });
  result.payloads = [{ text: "policy refusal", isError: true }];
  result.meta.agentMeta = {
    sessionId: "session-1",
    provider,
    model,
    agentHarnessId: "openclaw",
    providerRefusal: { provider, category },
  };
  return result;
}

type EntryParams = Parameters<typeof runEmbeddedAgentEntry<EmbeddedAgentRunResult>>[0];

function refusalConfig(
  overrides: {
    respectSessionPin?: boolean;
    model?: string;
    thinking?: "low" | "medium" | "high" | "max";
  } = {},
) {
  return {
    agents: {
      entries: {
        main: {
          model: {
            primary: `${primaryProvider}/${primaryModel}`,
            refusalFallback: {
              model: overrides.model ?? "katalyst/ds41@katalyst:work",
              ...(overrides.thinking ? { thinking: overrides.thinking } : { thinking: "max" }),
              ...(overrides.respectSessionPin === undefined
                ? {}
                : { respectSessionPin: overrides.respectSessionPin }),
            },
          },
        },
      },
    },
  };
}

function runEntry(
  runCandidate: EntryParams["runCandidate"] = async (provider, model, options) =>
    options.isFallbackRetry
      ? makeResult({ provider, model, text: "answer from ds41" })
      : makeRefusalResult(provider, model),
  overrides: Partial<Omit<EntryParams, "runCandidate" | "identity">> = {},
) {
  return runEmbeddedAgentEntry({
    selection: {
      cfg: refusalConfig(),
      provider: primaryProvider,
      model: primaryModel,
    },
    identity: { runId: "refusal-test", agentId: "main", sessionId: "session-1" },
    harness: createDirectHarness(),
    behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
    sessionOverride: { kind: "preserve" },
    ...overrides,
    runCandidate,
  });
}

const searchedModels = () => runWithModelFallback.mock.calls.map(([{ model }]) => model);

describe("runEmbeddedAgentEntry provider refusal fallback", () => {
  beforeEach(() => {
    setRuntimeConfigSnapshot({});
    resetFallbackSkipCacheForTest();
    logInfo.mockReset();
    runWithModelFallback.mockReset().mockImplementation(runFallback);
  });
  afterEach(clearRuntimeConfigSnapshot);

  it("retries a final refusal once with the configured model, profile, and thinking", async () => {
    const runCandidate = vi.fn<EntryParams["runCandidate"]>(async (provider, model, options) =>
      options.isFallbackRetry
        ? makeResult({ provider, model, text: "answer from ds41" })
        : makeRefusalResult(provider, model),
    );
    const result = await runEntry(runCandidate);

    expect(
      runCandidate.mock.calls.map(([provider, model, options]) => [
        provider,
        model,
        options.isFallbackRetry,
      ]),
    ).toEqual([
      [primaryProvider, primaryModel, false],
      ["katalyst", "ds41", true],
    ]);
    expect(searchedModels()).toEqual([primaryModel, "ds41"]);
    expect(runWithModelFallback.mock.calls[1]?.[0]).toMatchObject({
      provider: "katalyst",
      model: "ds41",
      userLockedAuthProfileId: "katalyst:work",
      fallbacksOverride: [],
      requestedRouteResolution: "raw",
    });
    expect(runCandidate.mock.calls[1]?.[2]).toMatchObject({
      isFallbackRetry: true,
      authProfileId: "katalyst:work",
      thinking: "max",
    });
    expect(runCandidate.mock.calls[1]?.[2].cyberAccessProgram).toBeUndefined();
    expect(result).toMatchObject({ provider: "katalyst", model: "ds41" });
    expect(result.result.payloads).toEqual([{ text: "answer from ds41" }]);
    expect(result.attempts).toContainEqual(
      expect.objectContaining({
        provider: primaryProvider,
        model: primaryModel,
        code: REFUSAL_FALLBACK_CODE,
      }),
    );
    expect(result.result.meta.executionTrace?.providerPolicyRetry).toEqual({
      category: "refusal",
      provider: "katalyst",
      model: "ds41",
    });
    expect(logInfo).toHaveBeenCalledWith(
      "provider_refusal_fallback",
      expect.objectContaining({
        event: "provider_refusal_fallback",
        phase: "started",
        runId: "refusal-test",
        fromProvider: primaryProvider,
        fromModel: primaryModel,
        toProvider: "katalyst",
        toModel: "ds41",
        category: "bio",
      }),
    );
    const refusalLogs = logInfo.mock.calls.filter(
      ([message]) => message === "provider_refusal_fallback",
    );
    expect(refusalLogs.map(([, meta]) => meta.phase)).toEqual(["started", "succeeded"]);
  });

  it("does not loop when the retry target also refuses", async () => {
    const runCandidate = vi.fn<EntryParams["runCandidate"]>(async (provider, model) =>
      makeRefusalResult(provider, model),
    );
    const result = await runEntry(runCandidate);

    expect(runCandidate).toHaveBeenCalledTimes(2);
    expect(searchedModels()).toEqual([primaryModel, "ds41"]);
    expect(result).toMatchObject({ provider: primaryProvider, model: primaryModel });
    expect(result.result.payloads).toEqual([{ text: "policy refusal", isError: true }]);
    expect(result.result.meta.executionTrace?.providerPolicyRetry).toBeUndefined();
    expect(result.attempts.some((attempt) => attempt.code === REFUSAL_FALLBACK_CODE)).toBe(false);
    const refusalLogs = logInfo.mock.calls.filter(
      ([message]) => message === "provider_refusal_fallback",
    );
    expect(refusalLogs.map(([, meta]) => meta.outcome)).toEqual([
      undefined,
      "retry_failed_original_refusal_restored",
    ]);
  });

  it("respects an explicit session model pin by default", async () => {
    const runCandidate = vi.fn<EntryParams["runCandidate"]>(async (provider, model) =>
      makeRefusalResult(provider, model),
    );
    const result = await runEntry(runCandidate, {
      selection: {
        cfg: refusalConfig(),
        provider: primaryProvider,
        model: primaryModel,
        sessionModelPin: true,
      },
    });

    expect(runCandidate).toHaveBeenCalledTimes(1);
    expect(result.provider).toBe(primaryProvider);
  });

  it("retries past a session pin only with respectSessionPin: false", async () => {
    const runCandidate = vi.fn<EntryParams["runCandidate"]>(async (provider, model, options) =>
      options.isFallbackRetry
        ? makeResult({ provider, model, text: "answer from ds41" })
        : makeRefusalResult(provider, model),
    );
    await runEntry(runCandidate, {
      selection: {
        cfg: refusalConfig({ respectSessionPin: false }),
        provider: primaryProvider,
        model: primaryModel,
        sessionModelPin: true,
      },
    });

    expect(runCandidate).toHaveBeenCalledTimes(2);
    expect(runCandidate.mock.calls[1]?.[1]).toBe("ds41");
  });

  it("never switches a locked model selection", async () => {
    const runCandidate = vi.fn<EntryParams["runCandidate"]>(async (provider, model) =>
      makeRefusalResult(provider, model),
    );
    await runEntry(runCandidate, {
      modelResolve: { prompt: "synthetic", modelSelectionLocked: true },
      selection: {
        cfg: refusalConfig({ respectSessionPin: false }),
        provider: primaryProvider,
        model: primaryModel,
        sessionModelPin: true,
      },
    });

    expect(runCandidate).toHaveBeenCalledTimes(1);
  });

  it("does not retry a misalignment refusal", async () => {
    const runCandidate = vi.fn<EntryParams["runCandidate"]>(async (provider, model) =>
      makeRefusalResult(provider, model, "misalignment"),
    );
    await runEntry(runCandidate);

    expect(runCandidate).toHaveBeenCalledTimes(1);
  });

  it("does not retry when a side effect is already committed", async () => {
    const runCandidate = vi.fn<EntryParams["runCandidate"]>(async (provider, model) =>
      makeRefusalResult(provider, model),
    );
    await runEntry(runCandidate, {
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => true },
    });

    expect(runCandidate).toHaveBeenCalledTimes(1);
    expect(logInfo).not.toHaveBeenCalled();
  });

  it("does not retry a yielded or hook-blocked turn", async () => {
    for (const meta of [
      { yielded: true },
      { error: { kind: "hook_block" as const, message: "blocked" } },
    ]) {
      const runCandidate = vi.fn<EntryParams["runCandidate"]>(async (provider, model) => {
        const result = makeRefusalResult(provider, model);
        result.meta = { ...result.meta, ...meta };
        return result;
      });
      await runEntry(runCandidate);
      expect(runCandidate).toHaveBeenCalledTimes(1);
    }
  });

  it("inherits the defaults refusal fallback when the agent model omits it", async () => {
    const runCandidate = vi.fn<EntryParams["runCandidate"]>(async (provider, model, options) =>
      options.isFallbackRetry
        ? makeResult({ provider, model, text: "answer from ds41" })
        : makeRefusalResult(provider, model),
    );
    const result = await runEntry(runCandidate, {
      selection: {
        cfg: {
          agents: {
            entries: { main: { model: `${primaryProvider}/${primaryModel}` } },
            defaults: {
              model: {
                primary: `${primaryProvider}/${primaryModel}`,
                refusalFallback: "katalyst/ds41",
              },
            },
          },
        },
        provider: primaryProvider,
        model: primaryModel,
      },
    });

    expect(runCandidate).toHaveBeenCalledTimes(2);
    expect(result.model).toBe("ds41");
  });
});
