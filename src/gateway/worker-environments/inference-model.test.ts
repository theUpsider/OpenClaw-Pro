import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { prepareSimpleCompletionModel } from "../../agents/simple-completion-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Model } from "../../llm/types.js";
import { resolveApprovedWorkerLocalModel, resolveApprovedWorkerModel } from "./inference-model.js";
import {
  config,
  MODEL,
  PROVIDER,
  logicalModel,
  params,
  request,
  sessionEntry,
  setup,
  WORKSPACE,
} from "./inference-runtime.test-support.js";
import { prepareWorkerTurnModel } from "./worker-turn-model.js";

// Capture the real implementation before setup replaces the module export with a spy.
const prepareModelWithPolicy = prepareSimpleCompletionModel;

const model: Model = {
  ...logicalModel,
  id: "operator-update-fixture",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
  params: { canonicalModelId: "opus" },
};
const modelRef = { provider: model.provider, model: model.id };
const modelKey = `${model.provider}/${model.id}`;
const configured: OpenClawConfig = {
  ...config,
  agents: {
    defaults: { model: { primary: modelKey }, models: { [modelKey]: {} } },
    entries: {
      "runtime-agent": { models: { [modelKey]: { agentRuntime: { id: "openclaw" } } } },
    },
  },
};
const requiredConfig = () => ({ ...config, cloudWorkers: { requiredProfile: "required" } });
const target = () => ({ ...params(request(), vi.fn()).sessionTarget, sessionEntry });
type Approval = Parameters<typeof resolveApprovedWorkerModel>[0];
async function modelFixture(
  options: Parameters<typeof setup>[1] = {},
  leaseConfig = options.config ?? requiredConfig(),
) {
  const runtime = setup(sessionEntry, { config: leaseConfig, ...options });
  const lease = await runtime.acquireRuntimeLease({
    config: leaseConfig,
    agentId: "runtime-agent",
    agentDir: "/gateway-agent",
    workspaceDir: WORKSPACE,
  });
  return Object.assign(lease, {
    runtime,
    approve: (overrides: Partial<Approval> = {}) =>
      resolveApprovedWorkerModel({
        target: target(),
        modelRef: request().modelRef,
        runtimeSnapshot: lease.snapshot,
        assertCurrent: () => undefined,
        ...overrides,
      }),
  });
}

it("rejects a native override before gateway or node credential preparation", async () => {
  await using fixture = await modelFixture();
  const nativeTarget = {
    ...target(),
    sessionEntry: { ...sessionEntry, agentRuntimeOverride: "acp-antigravity" },
  };
  expect(await fixture.approve({ target: nativeTarget })).toBeUndefined();
  expect(
    await resolveApprovedWorkerLocalModel({
      target: nativeTarget,
      modelRef: request().modelRef,
      runtimeSnapshot: fixture.snapshot,
      assertCurrent: () => undefined,
    }),
  ).toBeUndefined();
  expect(fixture.runtime.resolveAuthSelection).not.toHaveBeenCalled();
  expect(fixture.runtime.prepareModel).not.toHaveBeenCalled();
});

it("forwards current required worker authority through real model preparation", async () => {
  await using fixture = await modelFixture();
  const { runtime } = fixture;
  const reached = new Error("admitted selected-model resolver reached");
  const resolver = vi.fn(() => Promise.reject(reached));
  runtime.prepareModel.mockImplementation((input, assertCurrent) =>
    prepareModelWithPolicy({ ...input, modelResolver: resolver }, assertCurrent),
  );
  const assertCurrent = vi.fn();
  await expect(fixture.approve({ assertCurrent })).rejects.toBe(reached);
  expect(resolver).toHaveBeenCalledOnce();
  expect(runtime.prepareModel).toHaveBeenCalledWith(
    expect.objectContaining({ workerInferenceAuthority: { assertCurrent } }),
  );
});

it.each(["wrong session", "revoked selection"] as const)(
  "rejects required worker %s before provider preparation",
  async (state) => {
    await using fixture = await modelFixture();
    const { runtime } = fixture;
    const selected = createDeferred();
    let current = true;
    if (state === "revoked selection") {
      runtime.resolveAuthSelection.mockImplementation(() => selected.promise.then(() => undefined));
    }
    const pending = fixture.approve({
      target: {
        ...target(),
        sessionEntry:
          state === "wrong session" ? { ...sessionEntry, sessionId: "other" } : sessionEntry,
      },
      assertCurrent: () => {
        if (!current) {
          throw new Error("worker claim revoked");
        }
      },
    });
    if (state === "wrong session") {
      expect(await pending).toBeUndefined();
    } else {
      current = false;
      selected.resolve();
      await expect(pending).rejects.toThrow("worker claim revoked");
    }
    expect(runtime.prepareModel).not.toHaveBeenCalled();
  },
);

it.each([
  { allow: [], modelId: "provider-catalog-only", approved: true },
  {
    allow: [`${request().modelRef.provider}/${logicalModel.id}`],
    modelId: "known-but-unapproved",
    approved: false,
  },
])("applies the agent model policy to $modelId", async ({ allow, modelId, approved }) => {
  const policyConfig = {
    ...requiredConfig(),
    agents: { ...config.agents, defaults: { ...config.agents.defaults, modelPolicy: { allow } } },
  };
  await using fixture = await modelFixture({ config: policyConfig });
  const result = await fixture.approve({
    modelRef: { provider: request().modelRef.provider, model: modelId },
  });
  expect(result === undefined).toBe(!approved);
  expect(fixture.runtime.prepareModel).toHaveBeenCalledTimes(approved ? 1 : 0);
});

it("approves a worker-local configured model without resolving Gateway credentials", async () => {
  await using fixture = await modelFixture(
    {
      config: { ...structuredClone(configured), cloudWorkers: { requiredProfile: "required" } },
      configuredRuntimeModel: model,
    },
    configured,
  );
  const approved = await prepareWorkerTurnModel({
    target: params(request(), vi.fn()).sessionTarget,
    modelRef,
    runtimeSnapshot: fixture.snapshot,
    inferencePlacement: "worker",
    turn: { config: fixture.snapshot.config, workspaceDir: WORKSPACE },
    assertCurrent: () => undefined,
  });
  assert(approved && !("error" in approved));
  expect(approved.model).toBe(model);
  expect(fixture.runtime.resolveAuthSelection).not.toHaveBeenCalled();
  expect(fixture.runtime.prepareModel).not.toHaveBeenCalled();
});

it("prepares the worker's explicit OpenClaw runtime and the same session account together", async () => {
  const runtime = setup(
    { ...sessionEntry, agentRuntimeOverride: "openclaw" },
    {
      config: {
        agents: {
          defaults: config.agents.defaults,
          entries: {
            "runtime-agent": {
              models: {
                [`${PROVIDER}/${MODEL}`]: {
                  ...config.agents.entries["runtime-agent"].models[`${PROVIDER}/${MODEL}`],
                  agentRuntime: { id: "codex" },
                },
              },
            },
          },
        },
      },
    },
  );
  await runtime.withPreparedInference(async () => {});
  expect(runtime.prepareModel).toHaveBeenCalledWith(
    expect.objectContaining({
      agentRuntimeId: "openclaw",
      profileId: sessionEntry.authProfileOverride,
      bindAuthOwner: true,
    }),
  );
});

it.each([undefined, "fixture:other"])(
  "rejects a lost worker account pin before provider preparation (%s)",
  async (replacement) => {
    const runtime = setup(sessionEntry);
    runtime.resolveAuthSelection.mockResolvedValue(
      replacement
        ? { profileId: replacement, source: "auto", routeRequirement: undefined }
        : undefined,
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(runtime.withPreparedInference(async () => {})).rejects.toThrow(
        "selected account",
      );
      const input = runtime.resolveAuthSelection.mock.calls[attempt]?.[0];
      expect(input?.storePath).toBeUndefined();
      expect(input?.sessionEntry?.authProfileOverride).toBe(sessionEntry.authProfileOverride);
    }
    expect(runtime.prepareModel).not.toHaveBeenCalled();
  },
);
