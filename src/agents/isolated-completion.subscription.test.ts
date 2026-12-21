import { beforeEach, expect, it, vi } from "vitest";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  preparedModelRuntime,
  isolatedCompletionMocks as mocks,
  isolatedReply,
  isolatedRequest,
  nativeAuthPlan,
  prepareQuotaProfiles,
  registerIsolatedRuntime,
  resetIsolatedCompletionTestState,
  runIsolatedCompletion,
} from "./isolated-completion.test-support.js";

const builtin = await import("./harness/builtin-openclaw.js");

beforeEach(resetIsolatedCompletionTestState);

function observe(provider = "openai", authProfileId: string | undefined = provider + ":first") {
  return runIsolatedCompletion(
    isolatedRequest({
      purpose: "session-observer",
      timeoutMs: 30_000,
      config: {
        gateway: {
          controlUi: {
            sessionObserverModel: {
              primary: provider + "/gpt-test@" + provider + ":first",
            },
          },
        },
      },
      provider,
      authProfileId,
      agentHarnessRuntimeOverride: provider === "openai" ? "codex" : "openclaw",
    }),
  );
}

it.each(["openai", "anthropic"])(
  "never uses %s API keys when the observer profile is absent",
  async (provider) => {
    using factory = vi.spyOn(builtin, "createOpenClawAgentHarness");
    const dispatch = vi.fn(async () => isolatedReply());
    if (provider === "openai") {
      registerIsolatedRuntime("v2-native", dispatch);
    }
    mocks.ensureAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { [provider + ":default"]: { type: "api_key", provider, key: "synthetic" } },
    });
    mocks.prepareSimpleCompletionModel.mockResolvedValue({
      model: { provider, id: "gpt-test" },
      auth: { mode: "api-key", apiKey: "synthetic" },
    });
    await expect(observe(provider)).rejects.toThrow("subscription profile");
    expect(factory).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(mocks.prepareSimpleCompletionModel).not.toHaveBeenCalled();
    expect(mocks.resolveModelAsync).not.toHaveBeenCalled();
    expect(mocks.runCliAgent).not.toHaveBeenCalled();
  },
);

it("rejects an undeclared observer provider before loading its profile", async () => {
  await expect(observe("other")).rejects.toThrow("subscription profile");
  expect(mocks.ensureAuthProfileStore).not.toHaveBeenCalled();
  expect(mocks.prepareSimpleCompletionModel).not.toHaveBeenCalled();
});

it("rejects a metered host transport even when the profile and mode match", async () => {
  prepareQuotaProfiles();
  mocks.prepareSimpleCompletionModel.mockResolvedValue({
    model: { provider: "openai", id: "gpt-test", api: "openai-responses" },
    auth: { profileId: "openai:first", mode: "token", apiKey: "synthetic" },
  });
  await expect(observe()).rejects.toThrow("subscription profile");
  expect(mocks.prepareSimpleCompletionModel).toHaveBeenCalledOnce();
  expect(mocks.runCliAgent).not.toHaveBeenCalled();
});

it("rejects a matching profile backed by an API key", async () => {
  mocks.ensureAuthProfileStore.mockReturnValue({
    version: 1,
    profiles: { "openai:first": { type: "api_key", provider: "openai", key: "synthetic" } },
  });
  await expect(observe()).rejects.toThrow("subscription profile");
  expect(mocks.prepareSimpleCompletionModel).not.toHaveBeenCalled();
});

it("rejects an unbound observer and CLI dispatch even with an eligible profile", async () => {
  prepareQuotaProfiles();
  await expect(observe("openai", "")).rejects.toThrow("subscription profile");
  mocks.isCliRuntimeAliasForProvider.mockReturnValue(true);
  await expect(observe()).rejects.toThrow("subscription profile");
  expect(mocks.runCliAgent).not.toHaveBeenCalled();
});

it("dispatches only the pinned Codex subscription attempt, never defaults or rotation", async () => {
  mocks.ensureAuthProfileStore.mockReturnValue({
    version: 1,
    profiles: {
      "openai:first": {
        type: "oauth",
        provider: "openai",
        access: "synthetic",
        refresh: "synthetic",
        expires: 4102444800000,
      },
    },
  });
  const plan = { ...nativeAuthPlan, selectedAuthMode: "oauth" };
  mocks.prepareAgentRuntimeAuth.mockReturnValue({
    plan,
    attempts: [
      { kind: "implicit", plan },
      { kind: "profile", profileId: "openai:backup", plan },
      { kind: "profile", profileId: "openai:first", plan },
    ],
  });
  const dispatch = vi.fn(async () => isolatedReply());
  registerIsolatedRuntime("v2-native", dispatch);
  await expect(observe()).resolves.toMatchObject({ text: "done" });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      authorization: expect.objectContaining({
        owner: "harness",
        requireForwardedProfile: true,
        plan: expect.objectContaining({
          forwardedAuthProfileId: "openai:first",
          forwardedAuthProfileCandidateIds: ["openai:first"],
        }),
      }),
    }),
  );
});

function prepareClaudeSubscription(
  profileId = "anthropic:first",
  origin: "bundled" | "global" = "bundled",
) {
  Object.assign(preparedModelRuntime, {
    metadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [{ id: "anthropic", origin, cliBackends: ["claude-cli"] }],
    }),
  });
  const credential = { type: "token", provider: "anthropic", token: "synthetic" } as const;
  mocks.ensureAuthProfileStore.mockReturnValue({
    version: 1,
    profiles: { [profileId]: credential },
  });
  mocks.cliBackendAcceptsAuthProfileForwarding.mockReturnValue(true);
  mocks.runCliAgent.mockResolvedValue({ payloads: [{ text: "done" }] });
  return credential;
}

it.each(["token", "oauth"] as const)(
  "pins Anthropic %s to Claude CLI even with a host route",
  async (type) => {
    const credential = prepareClaudeSubscription();
    const admitted =
      type === "token"
        ? credential
        : {
            type,
            provider: "anthropic",
            access: "synthetic",
            refresh: "refresh",
            expires: Date.now() + 60000,
          };
    mocks.ensureAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { "anthropic:first": admitted },
    });
    await expect(observe("anthropic")).resolves.toMatchObject({ text: "done" });
    expect(mocks.runCliAgent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider: "claude-cli",
        authProfileId: "anthropic:first",
        modelProvider: "anthropic",
        isolatedCompletion: true,
      }),
    );
    const check = mocks.runCliAgent.mock.calls[0]?.[0].assertClaudeSubscription;
    expect(check).toBeDefined();
    expect(() => check?.("anthropic:first", { ...admitted })).not.toThrow();
    for (const changed of [
      undefined,
      { ...credential, token: "replacement" },
      { ...credential, provider: "other" },
      { type: "api_key" as const, provider: "anthropic", key: "synthetic" },
    ]) {
      expect(() => check?.("anthropic:first", changed)).toThrow("subscription profile");
    }
    expect(() => check?.("anthropic:other", admitted)).toThrow("subscription profile");
    expect(mocks.resolveCliExecutionAuthProfileId).not.toHaveBeenCalled();
    expect(mocks.prepareSimpleCompletionModel).not.toHaveBeenCalled();
  },
);

it.each(["native", "foreign", "unavailable", "api_key"])(
  "rejects %s Claude credentials or backend without a metered fallback",
  async (reason) => {
    const id = reason === "native" ? "anthropic:claude-cli" : "anthropic:first";
    prepareClaudeSubscription(id, reason === "foreign" ? "global" : "bundled");
    if (reason === "unavailable") {
      mocks.cliBackendAcceptsAuthProfileForwarding.mockReturnValue(false);
    }
    if (reason === "api_key") {
      mocks.ensureAuthProfileStore.mockReturnValue({
        version: 1,
        profiles: { [id]: { type: "api_key", provider: "anthropic", key: "synthetic" } },
      });
    }
    await expect(observe("anthropic", id)).rejects.toThrow("subscription profile");
    expect(mocks.runCliAgent).not.toHaveBeenCalled();
    expect(mocks.prepareSimpleCompletionModel).not.toHaveBeenCalled();
  },
);
