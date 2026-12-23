import type { ServerResponse } from "node:http";
import { text as readText } from "node:stream/consumers";
import { afterEach, expect, it, vi } from "vitest";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import type { ModelProviderConfig } from "../config/types.models.js";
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

const imageBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=";

type Reply = "answer" | "silent" | number;

function respond(response: ServerResponse, reply: Reply) {
  if (reply === "silent") {
    return;
  }
  if (reply === "answer") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(completion);
    return;
  }
  response.writeHead(reply, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { message: "Synthetic provider failure" } }));
}

async function askSideChat(scenario: {
  replies: { down: Reply[]; backup?: Reply[] };
  primary?: Partial<ModelProviderConfig>;
  backup?: Partial<ModelProviderConfig>;
  primaryInput?: Array<"text" | "image">;
  backupInput?: Array<"text" | "image">;
  withImage?: boolean;
  accounts?: string[];
}) {
  const state = await createOpenClawTestState({
    label: "companion-fallback",
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", OPENCLAW_PROMPT_CACHE_ASSERT: "0" },
  });
  const replies: Record<string, Reply[]> = {
    down: [...scenario.replies.down],
    backup: [...(scenario.replies.backup ?? [])],
  };
  const requests: Array<{ model: string; authorization?: string }> = [];
  let outcome: PromiseSettledResult<{ answer: string; ts: number }> | undefined;
  try {
    await withServer(
      (request, response) => {
        void readText(request).then((raw) => {
          const { model } = JSON.parse(raw) as { model: string };
          requests.push({ model, authorization: request.headers.authorization });
          respond(response, replies[model]?.shift() ?? "answer");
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
        const accounts = scenario.accounts ?? [];
        const profileId = (account: string) => `outage-fixture:${account}`;
        const cfg: OpenClawConfig = {
          ...base,
          ...(accounts.length
            ? {
                auth: {
                  profiles: Object.fromEntries(
                    accounts.map((account) => [
                      profileId(account),
                      { provider: "outage-fixture", mode: "api_key" as const },
                    ]),
                  ),
                  order: { "outage-fixture": accounts.map(profileId) },
                },
              }
            : {}),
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
              "outage-fixture": {
                ...provider,
                ...(accounts.length ? { apiKey: undefined } : {}),
                ...scenario.primary,
                models: provider.models.map((model) => ({
                  ...model,
                  contextWindow: 128_000,
                  input: scenario.primaryInput ?? ["text"],
                })),
              },
              "healthy-fixture": {
                ...provider,
                ...scenario.backup,
                models: [
                  {
                    ...provider.models[0]!,
                    id: "backup",
                    name: "backup",
                    contextWindow: 128_000,
                    input: scenario.backupInput ?? ["text"],
                  },
                ],
              },
            },
          },
        };
        if (accounts.length) {
          await state.writeAuthProfiles({
            version: 1,
            profiles: Object.fromEntries(
              accounts.map((account) => [
                profileId(account),
                { type: "api_key", provider: "outage-fixture", key: `synthetic-${account}` },
              ]),
            ),
          });
        }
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
          [outcome] = await Promise.allSettled([
            companion.ask({
              agentId: "main",
              sessionKey: "agent:main:main",
              question: "What is it doing?",
              connId: "conn-1",
              ownerId: "shared",
              ...(scenario.withImage
                ? { attachments: [{ mimeType: "image/png", content: imageBase64 }] }
                : {}),
            }),
          ]);
        } finally {
          companion.dispose();
          await settleCleanup();
        }
      },
    );
  } finally {
    await state.cleanup();
  }
  return { outcome, requests, models: requests.map(({ model }) => model) };
}

const answered = { status: "fulfilled", value: { answer } };

it.each<{ failure: string; reply: Reply; primary?: Partial<ModelProviderConfig> }>([
  { failure: "an outage response", reply: 502 },
  { failure: "a rate limit", reply: 429 },
  { failure: "a silent request", reply: "silent", primary: { timeoutSeconds: 1 } },
])("asks the next Side chat model after $failure", async ({ reply, primary }) => {
  const { outcome, models } = await askSideChat({ replies: { down: [reply, reply] }, primary });
  expect(models).toEqual(["down", "backup"]);
  expect(outcome).toMatchObject(answered);
});

it("keeps same-model retries for the last Side chat model", async () => {
  const { outcome, models } = await askSideChat({
    replies: { down: [502, 502], backup: [502, 502] },
  });
  expect(models).toEqual(["down", "backup", "backup", "backup"]);
  expect(outcome).toMatchObject(answered);
});

it.each([
  {
    fallback: "cannot read the image",
    scenario: { withImage: true, primaryInput: ["text" as const, "image" as const] },
  },
  {
    fallback: "has no credential",
    scenario: { backup: { apiKey: undefined, baseUrl: "https://backup.example.invalid/v1" } },
  },
])("retries the Side chat model when its fallback $fallback", async ({ scenario }) => {
  const { outcome, models } = await askSideChat({ ...scenario, replies: { down: [502] } });
  expect(models).toEqual(["down", "down"]);
  expect(outcome).toMatchObject(answered);
});

it("asks an image-capable fallback after one outage response", async () => {
  const { outcome, models } = await askSideChat({
    replies: { down: [502, 502] },
    withImage: true,
    primaryInput: ["text", "image"],
    backupInput: ["text", "image"],
  });
  expect(models).toEqual(["down", "backup"]);
  expect(outcome).toMatchObject(answered);
});

it("tries another account before the fallback after a rate limit", async () => {
  const { outcome, requests } = await askSideChat({
    replies: { down: [429] },
    accounts: ["first", "second"],
  });
  expect(requests).toEqual([
    { model: "down", authorization: "Bearer synthetic-first" },
    { model: "down", authorization: "Bearer synthetic-second" },
  ]);
  expect(outcome).toMatchObject(answered);
});
