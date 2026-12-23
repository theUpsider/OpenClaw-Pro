import { text as readText } from "node:stream/consumers";
import { afterEach, expect, it, vi } from "vitest";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  companionRuntimeConfig,
  observeCompanionCleanup,
  publishCompanionRuntime,
} from "./session-companion-runtime.test-support.js";
import { createSessionCompanion } from "./session-companion.js";

// mock-isolation: Keep the real retry policy while its backoff waits elapse immediately.
vi.mock("../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));

afterEach(async () => {
  vi.restoreAllMocks();
  await resetPreparedModelRuntimeSnapshotsForTest();
});

const answer = "The session is running tests.";
const completion = [
  JSON.stringify({
    id: "synthetic",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: "stop" }],
  }),
  "[DONE]",
]
  .map((data) => `data: ${data}\n\n`)
  .join("");

it("asks the next Side chat model after one provider outage response", async () => {
  const state = await createOpenClawTestState({
    label: "companion-fallback",
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", OPENCLAW_PROMPT_CACHE_ASSERT: "0" },
  });
  const requestedModels: unknown[] = [];
  try {
    await withServer(
      (request, response) => {
        void readText(request).then((raw) => {
          const { model } = JSON.parse(raw) as { model?: unknown };
          requestedModels.push(model);
          if (model === "down") {
            response.writeHead(502, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message: "Bad gateway" } }));
            return;
          }
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(completion);
        });
      },
      async (origin) => {
        const base = companionRuntimeConfig(
          { agents: { entries: { main: {} } }, plugins: { allow: [], slots: { memory: "none" } } },
          state.workspaceDir,
          "outage-fixture",
          ["main", "down"],
        );
        const provider = { ...base.models!.providers!["outage-fixture"]!, baseUrl: `${origin}/v1` };
        const cfg: OpenClawConfig = {
          ...base,
          agents: {
            ...base.agents,
            defaults: {
              ...base.agents?.defaults,
              utilityModel: {
                primary: "outage-fixture/down",
                fallbacks: ["healthy-fixture/backup"],
              },
            },
          },
          models: {
            ...base.models,
            providers: {
              "outage-fixture": provider,
              "healthy-fixture": {
                ...provider,
                models: [{ ...provider.models[0]!, id: "backup", name: "backup" }],
              },
            },
          },
        };
        await publishCompanionRuntime(cfg, state.configPath);
        const settleCleanup = observeCompanionCleanup();
        const companion = createSessionCompanion({
          scheduler: createTestGatewayScheduler(),
          getConfig: () => cfg,
          contextReader: {
            currentSessionId: async () => "session-1",
            read: async () => ({
              kind: "ready",
              context: { empty: true, messages: [], sessionId: "session-1" },
            }),
          },
          sessionObserver: {
            getCompanionSnapshotAsync: async () => ({ agentId: "main", notes: [] }),
          },
        });
        try {
          const [outcome] = await Promise.allSettled([
            companion.ask({
              agentId: "main",
              sessionKey: "agent:main:main",
              question: "What is it doing?",
              connId: "conn-1",
              ownerId: "shared",
            }),
          ]);
          expect(requestedModels).toEqual(["down", "backup"]);
          expect(outcome).toMatchObject({ status: "fulfilled", value: { answer } });
        } finally {
          companion.dispose();
          await settleCleanup();
        }
      },
    );
  } finally {
    await state.cleanup();
  }
});
