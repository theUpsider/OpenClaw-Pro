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

it("answers an API-key observer request when Codex runs a configured command", async () => {
  const root = dirs.make("isolated-configured-command-");
  for (const key of ["HOME", "CODEX_HOME", "OPENCLAW_STATE_DIR"]) {
    vi.stubEnv(key, root);
  }
  vi.stubEnv("OPENCLAW_QA_CODEX_APP_SERVER_VERSION", CODEX_APP_SERVER_VERSION);
  vi.stubEnv("OPENCLAW_QA_CODEX_AUTH_APP_SERVER_LOG", path.join(root, "messages.jsonl"));
  const node = resolveNodeRuntimeExecutable();
  assert(node, "The Codex adapter fixture requires a Node runtime");
  const requests: Array<{ authorization?: string; body: Record<string, unknown> }> = [];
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
        baseUrl: `${origin}/v1`,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        maxTokens: 128_000,
        compat: { supportedReasoningEfforts: ["none", "low", "medium", "high"] },
      };
      const harness = createCodexAppServerAgentHarness({
        bindingStore: testCodexAppServerBindingStore,
        pluginConfig: {
          appServer: {
            command: node,
            args: [
              path.join(repo, "test/e2e/qa-lab/runtime/codex-isolated-app-server.fixture.mjs"),
              "app-server",
            ],
            transport: "stdio",
            homeScope: "agent",
          },
        },
      });
      const config = {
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
        profiles: {
          "openai:manual": { type: "api_key", provider: "openai", key: "synthetic-selected-key" },
        },
      };
      await replaceRuntimeAuthProfileStoreSnapshotsAsync([{ agentDir: root, store: authStore }]);
      const fixture = await createIsolatedCompletionBoundaryFixture({
        config,
        root,
        catalog: { entries: [model], routeVariants: [model] },
        authStore,
        harness,
        resolveModel: async () => model,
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
          answerTokenBudget: 300,
          streamParams: { temperature: 0.2 },
          streamParamsMode: "preferred",
        });
        expect(result.text).toBe(assessment);
      } finally {
        await harness.dispose?.();
      }
    },
  );
  expect(requests).toHaveLength(1);
  expect(requests[0]?.authorization).toBe("Bearer synthetic-selected-key");
  expect(requests[0]?.body).toMatchObject({
    model: "gpt-6-luna",
    reasoning: { effort: "none" },
  });
  expect(requests[0]?.body.max_output_tokens).toBeGreaterThanOrEqual(300);
  expect(requests[0]?.body).not.toHaveProperty("temperature");
  expect(requests[0]?.body).not.toHaveProperty("tools");
});
