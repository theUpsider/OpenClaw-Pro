import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as runtimeConfig from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPassthroughEngineMethods } from "../../context-engine/context-engine.test-support.js";
import { registerLegacyContextEngine } from "../../context-engine/legacy.registration.js";
import { registerContextEngineForOwner } from "../../context-engine/registry.js";
import {
  captureContextEngineRegistryStateForTests,
  resetContextEngineRuntimeQuarantineForTests,
} from "../../context-engine/registry.test-support.js";
import type { ContextEngineHostCapability } from "../../context-engine/types.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import { FailoverError } from "../failover-error.js";
import { createContextEngineLogicalTurnLease } from "../harness/context-engine-logical-turn.js";
import { beginContextEngineLogicalTurn } from "../harness/context-engine-turn-begin.js";
import { createDirectHarness, makeResult } from "./run-entry.test-support.js";

const INCAPABLE_PROVIDER = "incapable-provider";
const capabilitiesFor = (provider: string): ContextEngineHostCapability[] =>
  provider === INCAPABLE_PROVIDER ? [] : ["assemble-before-prompt"];
const ensureSelectedAgentHarnessPluginMock = vi.hoisted(() =>
  vi.fn(async (_params: { provider?: string }) => undefined),
);

// mock-isolation: no harness plugin is loaded; host capabilities are keyed by provider.
vi.mock("../harness/runtime-plugin.js", () => ({
  ensureSelectedAgentHarnessPlugin: ensureSelectedAgentHarnessPluginMock,
}));
vi.mock("../harness/selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../harness/selection.js")>()),
  selectAgentHarness: ({ provider }: { provider: string }) => ({
    id: `${provider}-harness`,
    contextEngineHostCapabilities: capabilitiesFor(provider),
  }),
}));

const { runEmbeddedAgentEntry } = await import("./run-entry.js");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const ENGINE_ID = "fallback-chain-engine";
const config: OpenClawConfig = {
  plugins: { slots: { contextEngine: ENGINE_ID }, allow: ["fixture"] },
};

beforeAll(captureContextEngineRegistryStateForTests);
beforeEach(async () => {
  runtimeConfig.setRuntimeConfigSnapshot(config);
  ensureSelectedAgentHarnessPluginMock.mockReset().mockResolvedValue(undefined);
  await resetContextEngineRuntimeQuarantineForTests();
  await registerLegacyContextEngine();
  await registerContextEngineForOwner(
    ENGINE_ID,
    () => ({
      info: {
        id: ENGINE_ID,
        name: ENGINE_ID,
        hostRequirements: {
          "agent-run": { requiredCapabilities: ["assemble-before-prompt"] },
        },
      },
      ...createPassthroughEngineMethods(),
    }),
    "plugin:fixture",
    { allowSameOwnerRefresh: true },
  );
});
afterEach(() => {
  runtimeConfig.clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
});

async function runTurn(runId: string, fallbacks: string[], failing: string[] = []) {
  const served: Array<[provider: string, engine: string]> = [];
  const root = tempDirs.make("openclaw-run-entry-context-engine-");
  await runEmbeddedAgentEntry({
    selection: {
      cfg: config,
      provider: "primary-provider",
      model: "primary-model",
      agentDir: root,
      manifestPlugins: [],
      fallbacksOverride: fallbacks.map((provider) => `${provider}/model`),
    },
    identity: {
      runId,
      sessionId: `session-${runId}`,
      sessionKey: "agent:main:main",
      agentId: "main",
    },
    harness: createDirectHarness(root),
    behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
    sessionOverride: { kind: "preserve" },
    runCandidate: async (provider, model, options) => {
      const effective = await beginContextEngineLogicalTurn({
        lease: options.contextEngineLogicalTurnLease,
        host: {
          id: `agent-harness:${provider}`,
          label: provider,
          capabilities: capabilitiesFor(provider),
        },
      });
      served.push([provider, effective.engine.info.id]);
      if (failing.includes(provider)) {
        throw new FailoverError(`${provider} is down`, { reason: "server_error", provider, model });
      }
      return makeResult({ provider, model });
    },
  });
  return served;
}

describe("context engine across a model fallback chain", () => {
  it("ignores an incapable fallback that never runs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(runTurn("primary-serves", [INCAPABLE_PROVIDER])).resolves.toEqual([
      ["primary-provider", ENGINE_ID],
    ]);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("degraded"));
  });

  it("keeps the configured engine when an unused fallback's preparation would throw", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ensureSelectedAgentHarnessPluginMock.mockImplementation(async (params: unknown) => {
      if ((params as { provider: string }).provider === INCAPABLE_PROVIDER) {
        throw new Error("fallback harness preparation failed");
      }
    });

    await expect(runTurn("fallback-prepare-throws", [INCAPABLE_PROVIDER])).resolves.toEqual([
      ["primary-provider", ENGINE_ID],
    ]);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("degraded"));
  });

  it("degrades only the turn whose primary fails onto the incapable fallback", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      runTurn("primary-down", [INCAPABLE_PROVIDER], ["primary-provider"]),
    ).resolves.toEqual([
      ["primary-provider", ENGINE_ID],
      [INCAPABLE_PROVIDER, "legacy"],
    ]);
    const degraded = warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes("degraded"));
    expect(degraded).toHaveLength(1);
    expect(degraded[0]).toContain(
      "[session=agent:main:main sessionId=session-primary-down run=primary-down " +
        "requestedModel=primary-provider/primary-model " +
        `candidate=${INCAPABLE_PROVIDER}/model (fallback)]`,
    );
    expect(degraded[0]).toContain(`host "agent-harness:${INCAPABLE_PROVIDER}-harness" is missing`);

    await expect(runTurn("primary-back", [INCAPABLE_PROVIDER])).resolves.toEqual([
      ["primary-provider", ENGINE_ID],
    ]);
  });

  it("keeps the configured engine on a capable fallback ahead of an incapable one", async () => {
    await expect(
      runTurn("capable-fallback", ["capable-provider", INCAPABLE_PROVIDER], ["primary-provider"]),
    ).resolves.toEqual([
      ["primary-provider", ENGINE_ID],
      ["capable-provider", ENGINE_ID],
    ]);
  });

  it.each([
    ["a new chain member degrades", true],
    ["the same member refuses the switch", false],
  ] as const)("after a plugin reload hand-over, %s", async (_name, nextMember) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const lease = await createContextEngineLogicalTurnLease({
      identity: { runId: "hand-over", sessionId: "session-hand-over" },
      config,
    });
    const begin = (provider: string) =>
      beginContextEngineLogicalTurn({
        lease,
        host: { id: provider, label: provider, capabilities: capabilitiesFor(provider) },
      });
    try {
      await begin("primary-provider");
      await lease.handOver();
      if (nextMember) {
        lease.startCandidate({ provider: INCAPABLE_PROVIDER, model: "model" });
        await expect(begin(INCAPABLE_PROVIDER)).resolves.toMatchObject({
          registeredId: "legacy",
        });
      } else {
        await expect(begin(INCAPABLE_PROVIDER)).rejects.toThrow("cannot change to incompatible");
      }
    } finally {
      await lease.dispose();
    }
  });

  it("stays on the legacy path for members after the incapable one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      runTurn(
        "after-incapable",
        [INCAPABLE_PROVIDER, "capable-provider"],
        ["primary-provider", INCAPABLE_PROVIDER],
      ),
    ).resolves.toEqual([
      ["primary-provider", ENGINE_ID],
      [INCAPABLE_PROVIDER, "legacy"],
      ["capable-provider", "legacy"],
    ]);
  });

  it("degrades before dispatch when the attempted fallback harness is incompatible", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const served: Array<[string, string]> = [];
    const root = tempDirs.make("openclaw-run-entry-context-engine-");
    await runEmbeddedAgentEntry({
      selection: {
        cfg: config,
        provider: "primary-provider",
        model: "primary-model",
        agentDir: root,
        manifestPlugins: [],
        fallbacksOverride: [`${INCAPABLE_PROVIDER}/model`],
      },
      identity: {
        runId: "preflight-fallback",
        sessionId: "session-preflight-fallback",
        sessionKey: "agent:main:main",
        agentId: "main",
      },
      harness: createDirectHarness(root),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, options) => {
        if (provider === "primary-provider") {
          throw new FailoverError(`${provider} is down`, {
            reason: "server_error",
            provider,
            model,
          });
        }
        const effective = options.contextEngineLogicalTurnLease.begin();
        served.push([provider, effective.engine.info.id]);
        return makeResult({ provider, model });
      },
    });
    expect(served).toEqual([[INCAPABLE_PROVIDER, "legacy"]]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`host "agent-harness:${INCAPABLE_PROVIDER}-harness" is missing`),
    );
  });

  it("uses CLI backend capabilities when validating the attempted candidate host", async () => {
    const engineId = "cli-bootstrap-engine";
    const cliConfig: OpenClawConfig = {
      plugins: { slots: { contextEngine: engineId }, allow: ["fixture"] },
    };
    runtimeConfig.setRuntimeConfigSnapshot(cliConfig);
    await registerContextEngineForOwner(
      engineId,
      () => ({
        info: {
          id: engineId,
          name: engineId,
          hostRequirements: { "agent-run": { requiredCapabilities: ["bootstrap"] } },
        },
        ...createPassthroughEngineMethods(),
      }),
      "plugin:fixture",
      { allowSameOwnerRefresh: true },
    );
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => [
        {
          id: "incapable-cli",
          pluginId: "fixture",
          config: { command: "incapable-cli" },
          contextEngineHostCapabilities: [],
        },
      ],
    });
    const served: Array<[string, string, string]> = [];
    const root = tempDirs.make("openclaw-run-entry-context-engine-");
    try {
      await runEmbeddedAgentEntry({
        selection: {
          cfg: cliConfig,
          provider: "incapable-cli",
          model: "model",
          agentDir: root,
          manifestPlugins: [],
          fallbacksOverride: [],
        },
        identity: {
          runId: "cli-host-capabilities",
          sessionId: "session-cli-host-capabilities",
          sessionKey: "agent:main:main",
          agentId: "main",
        },
        harness: createDirectHarness(root),
        behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
        sessionOverride: { kind: "preserve" },
        runCandidate: async (provider, model, options) => {
          const effective = options.contextEngineLogicalTurnLease.begin();
          served.push([provider, options.route.kind, effective.engine.info.id]);
          return makeResult({ provider, model });
        },
      });
    } finally {
      cliBackendsTesting.resetDepsForTest();
    }
    expect(served).toEqual([["incapable-cli", "cli", "legacy"]]);
  });

  it("keeps local fallback dispatch when candidate harness preparation fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ensureSelectedAgentHarnessPluginMock.mockImplementation(async (params) => {
      if (params.provider === "fallback-provider") {
        throw new Error("local harness preparation failed");
      }
    });
    const served: Array<[string, string]> = [];
    const root = tempDirs.make("openclaw-run-entry-context-engine-");
    await runEmbeddedAgentEntry({
      selection: {
        cfg: config,
        provider: "primary-provider",
        model: "primary-model",
        agentDir: root,
        manifestPlugins: [],
        fallbacksOverride: ["fallback-provider/model"],
      },
      identity: {
        runId: "local-prepare-failure",
        sessionId: "session-local-prepare-failure",
        sessionKey: "agent:main:main",
        agentId: "main",
      },
      harness: createDirectHarness(root),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, options) => {
        if (provider === "primary-provider") {
          throw new FailoverError(`${provider} is down`, {
            reason: "server_error",
            provider,
            model,
          });
        }
        const effective = options.contextEngineLogicalTurnLease.begin();
        served.push([provider, effective.engine.info.id]);
        return makeResult({ provider, model });
      },
    });
    expect(served).toEqual([["fallback-provider", "legacy"]]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "a model fallback candidate harness could not be validated before dispatch",
      ),
    );
  });
});
