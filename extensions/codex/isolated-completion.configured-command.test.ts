import fs from "node:fs";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshotsAsync,
  type AuthProfileStore,
} from "openclaw/plugin-sdk/agent-runtime";
import type { Model } from "openclaw/plugin-sdk/llm";
import { createIsolatedCompletionBoundaryFixture } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveNodeRuntimeExecutable } from "openclaw/plugin-sdk/process-runtime";
import { useAutoCleanupTempDirTracker, withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createCodexAppServerAgentHarness } from "./harness.js";
import { testCodexAppServerBindingStore } from "./src/app-server/session-binding.test-helpers.js";
import { CODEX_APP_SERVER_VERSION } from "./src/app-server/version.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  vi.unstubAllEnvs();
});

const assessment = JSON.stringify({
  headline: "Checking the fix",
  assessment: "Tests are passing.",
  health: "on-track",
});

const fixtureArgs = [
  path.join(repo, "test/e2e/qa-lab/runtime/codex-isolated-app-server.fixture.mjs"),
  "app-server",
];

async function observeWithConfiguredCommand(params: {
  commandSource: "config" | "environment";
  profile: AuthProfileStore["profiles"][string];
  completeWithSubscription?: boolean;
}) {
  const root = dirs.make("isolated-configured-command-");
  for (const key of ["HOME", "CODEX_HOME", "OPENCLAW_STATE_DIR"]) {
    vi.stubEnv(key, root);
  }
  const node = resolveNodeRuntimeExecutable();
  assert(node, "The Codex adapter fixture requires a Node runtime");
  const log = path.join(root, "messages.jsonl");
  vi.stubEnv("OPENCLAW_QA_CODEX_APP_SERVER_VERSION", CODEX_APP_SERVER_VERSION);
  vi.stubEnv("OPENCLAW_QA_CODEX_AUTH_APP_SERVER_LOG", log);
  const fromEnvironment = params.commandSource === "environment";
  vi.stubEnv("OPENCLAW_CODEX_APP_SERVER_BIN", fromEnvironment ? node : "");
  vi.stubEnv("OPENCLAW_CODEX_APP_SERVER_ARGS", fromEnvironment ? fixtureArgs.join(" ") : "");
  const requests: Array<{ authorization?: string; body: Record<string, unknown> }> = [];
  let text: string | undefined;
  await withServer(
    (request, response) => {
      void readText(request).then((raw) => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        requests.push({ authorization: request.headers.authorization, body });
        const effort = (body.reasoning as { effort?: string } | undefined)?.effort;
        if (body.temperature !== undefined && effort !== "none") {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ error: { message: "Unsupported parameter: 'temperature'" } }),
          );
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const frame of [
          { type: "response.created", response: { id: "resp_synthetic" } },
          {
            type: "response.completed",
            response: {
              id: "resp_synthetic",
              status: "completed",
              output: [
                {
                  id: "msg_synthetic",
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: assessment, annotations: [] }],
                },
              ],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ]) {
          response.write(`data: ${JSON.stringify(frame)}\n\n`);
        }
        response.end();
      });
    },
    async (origin) => {
      const model: Model<"openai-responses"> = {
        provider: "openai",
        id: "gpt-6-luna",
        name: "Synthetic Luna",
        api: "openai-responses",
        baseUrl: params.completeWithSubscription ? "https://api.openai.com/v1" : `${origin}/v1`,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        maxTokens: 128_000,
        compat: { supportedReasoningEfforts: ["none", "low", "medium", "high"] },
      };
      const subscription: Model<"openai-chatgpt-responses"> = {
        ...model,
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
      };
      const harness = createCodexAppServerAgentHarness({
        bindingStore: testCodexAppServerBindingStore,
        pluginConfig: {
          appServer: {
            ...(fromEnvironment ? {} : { command: node, args: fixtureArgs }),
            transport: "stdio",
            homeScope: "agent",
          },
        },
      });
      const config = params.completeWithSubscription
        ? {}
        : {
            models: {
              providers: {
                openai: {
                  baseUrl: `${origin}/v1`,
                  apiKey: "synthetic-selected-key",
                  models: [],
                },
              },
            },
          };
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: { "openai:manual": params.profile },
      };
      await replaceRuntimeAuthProfileStoreSnapshotsAsync([{ agentDir: root, store: authStore }]);
      const fixture = await createIsolatedCompletionBoundaryFixture({
        config,
        root,
        catalog: {
          entries: [model],
          routeVariants: params.completeWithSubscription ? [model, subscription] : [model],
        },
        authStore,
        harness,
        resolveModel: async (call) =>
          params.completeWithSubscription && call > 1 ? subscription : model,
      });
      try {
        const result = await fixture.run({
          purpose: "session-observer",
          config,
          provider: "openai",
          model: "gpt-6-luna",
          systemPrompt: "Return one raw JSON object only.",
          prompt: "Judge the session.",
          agentHarnessRuntimeOverride: "codex",
          agentDir: root,
          workspaceDir: root,
          timeoutMs: 20_000,
          authProfileId: "openai:manual",
          thinkLevel: "off",
          outputTextPolicy: "strict-visible",
          ...(params.completeWithSubscription
            ? {}
            : {
                answerTokenBudget: 300,
                streamParams: { temperature: 0.2 },
                streamParamsMode: "preferred" as const,
              }),
        });
        text = result.text;
      } finally {
        await harness.dispose?.();
      }
    },
  );
  const messages: Array<{ method?: string }> = fs.existsSync(log)
    ? fs
        .readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return { text, requests, methods: messages.map(({ method }) => method) };
}

it.each(["config", "environment"] as const)(
  "answers an API-key observer request when Codex runs a command from %s",
  async (commandSource) => {
    const { text, requests, methods } = await observeWithConfiguredCommand({
      commandSource,
      profile: { type: "api_key", provider: "openai", key: "synthetic-selected-key" },
    });
    expect(text).toBe(assessment);
    expect(methods).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.authorization).toBe("Bearer synthetic-selected-key");
    expect(requests[0]?.body).toMatchObject({
      model: "gpt-6-luna",
      reasoning: { effort: "none" },
    });
    expect(requests[0]?.body.max_output_tokens).toBeGreaterThanOrEqual(300);
    expect(requests[0]?.body).not.toHaveProperty("temperature");
    expect(requests[0]?.body).not.toHaveProperty("tools");
  },
);

it("keeps a subscription observer request inside the configured Codex command", async () => {
  const { text, requests, methods } = await observeWithConfiguredCommand({
    commandSource: "config",
    completeWithSubscription: true,
    profile: {
      type: "oauth",
      provider: "openai",
      access: "synthetic-allowed-access",
      refresh: "synthetic-allowed-refresh",
      expires: 4_102_444_800_000,
      accountId: "synthetic-allowed-account",
    },
  });
  expect(text).toBe("Completed as synthetic-allowed-account");
  expect(requests).toEqual([]);
  expect(methods).toContain("turn/start");
});
