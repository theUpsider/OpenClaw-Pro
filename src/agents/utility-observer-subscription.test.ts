import { beforeEach, expect, it, vi } from "vitest";
import {
  isolatedCompletionMocks as mocks,
  isolatedRequest,
  resetIsolatedCompletionTestState,
  runIsolatedCompletion,
} from "./isolated-completion.test-support.js";
import { runUtilityCompletion } from "./utility-completion.js";

beforeEach(resetIsolatedCompletionTestState);

it("exhausts only the observer profiles without dispatching with available API keys", async () => {
  const routes = [
    "openai/gpt-test@openai:first",
    "openai/gpt-test@openai:second",
    "anthropic/other@anthropic:team",
  ] as const;
  mocks.ensureAuthProfileStore.mockReturnValue({
    version: 1,
    profiles: {
      "openai:default": { type: "api_key", provider: "openai", key: "synthetic" },
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "synthetic" },
    },
  });
  const onAttempt = vi.fn();
  await expect(
    runUtilityCompletion(
      {
        ...isolatedRequest({
          purpose: "session-observer",
          authProfileId: "openai:first",
          config: {
            agents: {
              defaults: {
                model: { primary: "chat/main", fallbacks: ["chat/backup"] },
                utilityModel: { primary: "local/small", fallbacks: ["local/small"] },
              },
            },
            gateway: {
              controlUi: {
                sessionObserverModel: { primary: routes[0], fallbacks: routes.slice(1) },
              },
            },
          },
        }),
        useUtilityModel: true,
        onAttempt,
      },
      runIsolatedCompletion,
    ),
  ).rejects.toThrow();
  expect(
    onAttempt.mock.calls.map(([r]) => r.provider + "/" + r.model + "@" + r.authProfileId),
  ).toEqual(routes);
  expect(mocks.ensureAuthProfileStore).toHaveBeenCalledTimes(3);
  expect(mocks.prepareSimpleCompletionModel).not.toHaveBeenCalled();
  expect(mocks.ensureSelectedAgentHarnessPlugin).not.toHaveBeenCalled();
  expect(mocks.runCliAgent).not.toHaveBeenCalled();
});
