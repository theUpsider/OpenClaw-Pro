import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { runIsolatedCompletion } from "../agents/isolated-completion.js";
import "../agents/utility-completion.js";
import { onAgentEvent } from "../infra/agent-events.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { defaultCompleteModel, defaultPrepareModel } from "./session-observer-model.js";
import {
  advanceAndFlush,
  expectBroadcast,
  expectPersisted,
  useObserverSuite,
} from "./session-observer-suite.test-support.js";
import {
  flushObserver,
  modelMessage,
  observerOwnerEmail,
  startAndAddToolNotes,
} from "./session-observer.test-utils.js";

vi.mock(import("../agents/isolated-completion.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  runIsolatedCompletion: vi.fn(),
}));

const isolated = vi.mocked(runIsolatedCompletion);
const { createHarness } = useObserverSuite();
const routes = [
  "openai/gpt-test@openai:pro",
  "openai/gpt-test@openai:business",
  "anthropic/claude-test@anthropic:team",
] as const;
const digest = { headline: "Checking the fix", health: "on-track" } as const;

let state: OpenClawTestState;
let profileId: string;
beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true });
  profileId = (await ensureCanonicalUserProfileForEmail(observerOwnerEmail)).id;
});
beforeEach(() => {
  isolated.mockReset();
});
afterAll(async () => {
  await state.cleanup();
});

async function tick(harness: ReturnType<typeof createHarness>) {
  await advanceAndFlush(12_000);
  await vi.dynamicImportSettled();
  await Promise.allSettled(harness.completeModel.mock.results.map((r) => r.value));
  await flushObserver();
}

const scenarios = [
  "worker recovery",
  "worker exhaustion",
  "recovery",
  "immediate success",
  "exhaustion",
  "empty fallbacks",
  "cancellation",
];
it.each(scenarios)(
  "observes through the configured utility or dedicated observer profiles: %s",
  async (name) => {
    const worker = name.startsWith("worker ");
    const scenario = name.replace("worker ", "");
    const harness = createHarness({
      config: {
        agents: {
          defaults: {
            model: { primary: "openai/main", fallbacks: ["openai/expensive"] },
            utilityModel: worker
              ? { primary: "local/small", fallbacks: ["local/small"] }
              : {
                  primary: routes[0],
                  fallbacks: scenario === "empty fallbacks" ? [] : routes.slice(1),
                },
          },
        },
        gateway: {
          controlUi: {
            sessionObserver: true,
            sessionObserverModel: worker
              ? { primary: routes[0], fallbacks: routes.slice(1) }
              : undefined,
          },
          roles: {
            default: "member",
            definitions: {
              member: {
                agents: "*",
                scopes: ["operator.read", "operator.write"],
                sessions: { others: "none" },
                modelPolicy: { allow: ["openai/main", "openai/gpt-test", "anthropic/claude-test"] },
              },
            },
          },
        },
      },
      readSession: vi.fn(() => ({
        sessionId: "session-id",
        updatedAt: 0,
        createdActor: { type: "human", source: "profile", id: profileId },
      })),
      prepareModel: vi.fn(defaultPrepareModel),
      completeModel: vi.fn(defaultCompleteModel),
    });
    const notices: unknown[] = [];
    const unsubscribe = onAgentEvent((event) => {
      if (event.stream === "notice" && event.runId === "run-1") {
        notices.push(event.data.message);
      }
    });
    isolated.mockImplementation(async ({ provider, model }) => {
      const index = isolated.mock.calls.length - 1;
      if (scenario === "immediate success" || (scenario === "recovery" && index === 2)) {
        return { ...modelMessage(digest), provider, model };
      }
      if (scenario === "cancellation") {
        harness.subscribers.unsubscribe("conn-1", "agent:main:session-1");
      }
      const status = index % 3 === 1 ? 429 : 502;
      throw Object.assign(
        new Error(status === 429 ? "HTTP 429 Too Many Requests" : "HTTP 502 Bad Gateway"),
        { status },
      );
    });
    const attempted = () =>
      isolated.mock.calls.map(([r]) => r.provider + "/" + r.model + "@" + r.authProfileId);
    const expected =
      scenario === "recovery" || scenario === "exhaustion" ? routes : routes.slice(0, 1);
    try {
      await startAndAddToolNotes(harness.observer);
      await tick(harness);
      expect(attempted()).toEqual(expected);
      expect(notices).toEqual([]);
      const authority = isolated.mock.calls[0]?.[0].operatorAuthority;
      expect(authority).toMatchObject({ profileId });
      for (const [request] of isolated.mock.calls) {
        expect(request.operatorAuthority).toBe(authority);
        expect(request.purpose).toBe("session-observer");
      }
      if (scenario === "recovery" || scenario === "immediate success") {
        expectBroadcast(harness, digest);
        expectPersisted(harness, digest);
        return;
      }
      if (scenario === "cancellation") {
        expect(isolated.mock.calls[0]?.[0].abortSignal?.aborted).toBe(true);
        await tick(harness);
        expect(attempted()).toEqual(expected);
        expect(notices).toEqual([]);
      } else {
        await tick(harness);
        await tick(harness);
        expect(attempted()).toEqual([...expected, ...expected]);
        expect(notices).toEqual([expect.stringContaining("stopped for this run")]);
        expect(notices[0]).not.toMatch(/openai:pro|openai:business|anthropic:team/u);
      }
      expect(harness.broadcastToConnIds).not.toHaveBeenCalled();
      expect(harness.persistDigest).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  },
);
