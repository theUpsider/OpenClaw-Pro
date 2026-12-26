import fs from "node:fs";
import http from "node:http";
import { expect, it } from "vitest";
import type { WorkerInferenceContext } from "../../../packages/gateway-protocol/src/schema/worker-inference.js";
import { withinTest } from "../../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { acquireAgentRunPreparedModelRuntime } from "../../agents/prepared-model-runtime.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../agents/prepared-model-runtime.test-support.js";
import { makeConfiguredModel } from "../../agents/test-helpers/provider-model-fixture.js";
import { createToolSurfacePresentationForTest } from "../../agents/tool-surface-plan.test-support.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  claimAgentRunDelegatedAuthority,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
  resetAgentRunRegistryForTest,
} from "../../infra/agent-run-registry.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { clearActivePluginRegistry } from "../../plugins/runtime.js";
import { createColdPluginFixture } from "../../plugins/test-helpers/cold-plugin-fixtures.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import { createWorkerPlacementTools } from "../../worker/worker-placement-tools.js";
import { createWorkerConnectionIdentity } from "./connection-identity.test-support.js";
import { createWorkerInferenceManager, executeWorkerInference } from "./inference.js";
import { createSink } from "./inference.test-support.js";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import { advancePlacementFixtureToActive } from "./placement-test-fixtures.js";
import { bindWorkerTurnCapabilities, bindWorkerTurnOwner } from "./placement-turn-claim-events.js";
import { createWorkerGatewayToolRuntime } from "./worker-gateway-tool-runtime.js";
import { prepareWorkerTurnModel } from "./worker-turn-model.js";

it(
  "switches providers and models on one worker placement, returns worker tool output and rejects a missing pin",
  { timeout: 60000 },
  async ({ signal }) => {
    await withOpenClawTestState({ label: "provider-switch" }, async (state) => {
      const first = "switch-alpha";
      const second = "switch-beta";
      const providers = [first, second];
      const models = ["first", "second"];
      const effects: string[] = [];
      const workerDir = state.path("worker");
      fs.mkdirSync(workerDir);
      fs.writeFileSync(state.workspaceDir + "/origin.txt", "gateway-decoy");
      fs.writeFileSync(workerDir + "/origin.txt", "worker-only-marker");
      const handleProviderRequest = async (
        request: http.IncomingMessage,
        response: http.ServerResponse,
      ) => {
        let body = "";
        for await (const chunk of request) {
          body += chunk;
        }
        const { model, messages, tools } = JSON.parse(body);
        const result = messages.at(-1);
        const useTool = model === "second" && result.role !== "tool";
        effects.push(
          [
            request.url,
            model,
            result.role,
            result.role === "tool" ? result.content : tools[0].function.name,
          ].join(":"),
        );
        const delta = useTool
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: "call_read",
                  type: "function",
                  function: { name: "read", arguments: JSON.stringify({ path: "origin.txt" }) },
                },
              ],
            }
          : { content: "done-" + model };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const choice of [
          { delta: { role: "assistant", ...delta }, finish_reason: null },
          { delta: {}, finish_reason: useTool ? "tool_calls" : "stop" },
        ]) {
          response.write(
            "data: " +
              JSON.stringify({
                id: "synthetic",
                object: "chat.completion.chunk",
                created: 1,
                model,
                choices: [{ index: 0, ...choice }],
              }) +
              "\n\n",
          );
        }
        response.end("data: [DONE]\n\n");
      };
      const server = http.createServer((request, response) => {
        void handleProviderRequest(request, response).catch((error: unknown) => {
          response.destroy(error instanceof Error ? error : new Error("Synthetic provider failed"));
        });
      });
      const reservation = await reserveTestPortListener({
        offsets: [0],
        createListener: () => server,
      });
      await runQaGatewayFixture(
        async () => {
          const address = server.address();
          if (!address || typeof address === "string") {
            throw new Error("Missing loopback provider address");
          }
          const endpoint = `http://127.0.0.1:${address.port}`;
          const paths = providers.map((provider) => {
            const pluginDir = state.path(provider);
            fs.mkdirSync(pluginDir);
            const plugin = createColdPluginFixture({
              rootDir: pluginDir,
              pluginId: provider,
              providerId: provider,
              manifest: {
                providers: [provider],
                channels: [],
                channelConfigs: {},
                providerAuthChoices: [],
              },
            });
            fs.writeFileSync(
              plugin.runtimeSource,
              `module.exports = { id: "${provider}", register(api) { api.registerProvider({id:"${provider}", label:"Synthetic provider", auth:[]}); } };`,
            );
            return pluginDir;
          });
          const config: OpenClawConfig = {
            cloudWorkers: { requiredProfile: "development" },
            agents: {
              defaults: {
                workspace: state.workspaceDir,
                model: `${first}/first`,
                models: { [`${first}/first`]: {}, [`${second}/second`]: {} },
              },
              entries: { main: {} },
            },
            models: {
              mode: "replace",
              providers: Object.fromEntries(
                providers.map((provider) => [
                  provider,
                  {
                    api: "openai-completions",
                    apiKey: "synthetic-only",
                    baseUrl: `${endpoint}/${provider}/v1`,
                    models: models.map((id) =>
                      makeConfiguredModel({
                        id,
                        name: "Boundary model",
                        reasoning: false,
                        contextWindow: 8192,
                        maxTokens: 128,
                      }),
                    ),
                  },
                ]),
              ),
            },
            plugins: {
              allow: providers,
              load: { paths },
              entries: { [first]: { enabled: true }, [second]: { enabled: true } },
              slots: { memory: "none" },
            },
          };
          await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, async () => {
            const database = openOpenClawStateDatabase();
            const placements = createWorkerSessionPlacementStore({ database });
            await resetPreparedModelRuntimeSnapshotsForTest();
            clearPluginMetadataLifecycleCaches();
            try {
              await using lease = await acquireAgentRunPreparedModelRuntime({
                config,
                agentId: "main",
                agentDir: state.agentDir(),
                workspaceDir: state.workspaceDir,
              });
              const session = {
                sessionId: `session-switch`,
                agentId: "main",
                sessionKey: `agent:main:switch`,
              };
              const target = {
                ...session,
                storePath: state.statePath("agents", "main", "sessions", "sessions.sqlite"),
              };
              await upsertSessionEntryCore(target, {
                sessionId: session.sessionId,
                updatedAt: 1,
                agentRuntimeOverride: "openclaw",
              });
              const active = await advancePlacementFixtureToActive(placements, database, {
                ...session,
                executionMode: "worker-turn",
              });
              const manager = createWorkerInferenceManager({ execute: executeWorkerInference });
              try {
                await manager.ready();
                for (const mode of [...models, "pinned"]) {
                  const claim = await placements.claimTurn({
                    ...session,
                    claimId: `claim-${mode}`,
                    runId: `run-${mode}`,
                    owner: {
                      kind: "worker",
                      environmentId: active.environmentId,
                      ownerEpoch: active.activeOwnerEpoch,
                    },
                  });
                  const claimAuthority = await placements.prepareTurnClaimAuthority(claim);
                  const instance = { runId: claim.runId, instanceId: `instance-${mode}` };
                  registerAgentRunContext(claim.runId, session);
                  const runAuthority = claimAgentRunDelegatedAuthority(instance, () => {
                    if (!claimAuthority.isCurrent()) {
                      throw new Error("Persisted worker claim revoked");
                    }
                  });
                  await bindWorkerTurnOwner(
                    placements,
                    claim,
                    undefined,
                    instance,
                    target,
                    () => {
                      if (!validateAgentRunDelegatedAuthority(runAuthority)) {
                        throw new Error("Admitted run revoked");
                      }
                    },
                    undefined,
                    undefined,
                    undefined,
                    {},
                  );
                  const assertCurrent = () => {
                    if (
                      !claimAuthority.isCurrent() ||
                      !validateAgentRunDelegatedAuthority(runAuthority)
                    ) {
                      throw new Error("expired worker turn");
                    }
                  };
                  const policy = {
                    workspaceOnly: true,
                    readOnly: true,
                    applyPatchEnabled: false,
                    applyPatchWorkspaceOnly: true,
                    imageSanitization: {},
                  };
                  const toolSurface = createWorkerGatewayToolRuntime({
                    assertCurrent,
                    signal,
                    prepare: async () => ({
                      tools: [],
                      presentation: createToolSurfacePresentationForTest(),
                      policy,
                    }),
                  });
                  try {
                    const modelRef = {
                      provider: mode === "first" ? first : second,
                      model: mode === "pinned" ? "second" : mode,
                    };
                    const prepare = () =>
                      prepareWorkerTurnModel({
                        target,
                        modelRef,
                        runtimeSnapshot: lease.snapshot,
                        inferencePlacement: "gateway",
                        turn: { abortSignal: signal, workspaceDir: state.workspaceDir },
                        assertCurrent,
                      });
                    if (mode === "pinned") {
                      await upsertSessionEntryCore(target, {
                        sessionId: session.sessionId,
                        updatedAt: 2,
                        agentRuntimeOverride: "openclaw",
                        authProfileOverride: "other:missing",
                        authProfileOverrideSource: "user",
                      });
                      for (let n = 0; n < 2; n++) {
                        await expect(prepare()).rejects.toThrow("selected account");
                      }
                      continue;
                    }
                    const { inference } = await prepare();
                    bindWorkerTurnCapabilities(placements, claim, { inference, toolSurface });
                    const identity = createWorkerConnectionIdentity(claim, {
                      credentialExpiresAtMs: Date.now() + 60000,
                      protocolFeatures: ["worker-inference-v1"],
                    });
                    const read = createWorkerPlacementTools({
                      ...session,
                      runId: claim.runId,
                      cwd: workerDir,
                      containmentRoot: workerDir,
                      policy,
                      execAuthority: undefined,
                    }).find((tool) => tool.name === "read");
                    if (!read) {
                      throw new Error("missing worker read tool");
                    }
                    const context: WorkerInferenceContext = {
                      messages: [{ role: "user", content: "Check origin", timestamp: 1 }],
                      tools: [
                        {
                          name: read.name,
                          description: read.description,
                          parameters: read.parameters,
                        },
                      ],
                    };
                    const infer = async (turnId: string) => {
                      const { sink, terminal } = createSink();
                      const started = await manager.start({
                        identity,
                        sessionTarget: target,
                        sink,
                        assertSourceCurrent: assertCurrent,
                        request: {
                          sessionId: session.sessionId,
                          runId: claim.runId,
                          runEpoch: active.activeOwnerEpoch,
                          turnId,
                          modelRef,
                          context,
                          options: { maxTokens: 128 },
                        },
                      });
                      if (!started.ok) {
                        throw new Error(started.reason);
                      }
                      started.launch();
                      const { outcome } = (await withinTest(terminal, signal)).payload;
                      if (outcome.type !== "done") {
                        throw new Error(JSON.stringify(outcome));
                      }
                      return outcome.message;
                    };
                    let message = await infer("initial");
                    if (mode === "second") {
                      const call = message.content[0];
                      if (call?.type !== "toolCall" || call.name !== read.name) {
                        throw new Error("missing read call");
                      }
                      const result = await read.execute(call.id, call.arguments, signal);
                      expect(result.content).toEqual([
                        { type: "text", text: "worker-only-marker" },
                      ]);
                      context.messages.push(message, {
                        role: "toolResult",
                        toolCallId: call.id,
                        toolName: call.name,
                        content: result.content,
                        isError: false,
                        timestamp: 2,
                      });
                      message = await infer("followup");
                    }
                    expect(message.content).toEqual([{ type: "text", text: "done-" + mode }]);
                  } finally {
                    await toolSurface.close();
                    releaseAgentRunDelegatedAuthority(runAuthority);
                    claimAuthority.release();
                    if (placements.get(session.sessionId)?.turnClaim) {
                      await placements.releaseTurn(claim);
                    }
                  }
                }
                expect(effects).toEqual([
                  "/switch-alpha/v1/chat/completions:first:user:read",
                  "/switch-beta/v1/chat/completions:second:user:read",
                  "/switch-beta/v1/chat/completions:second:tool:worker-only-marker",
                ]);
              } finally {
                await manager.stop();
              }
            } finally {
              await resetPreparedModelRuntimeSnapshotsForTest();
              await clearActivePluginRegistry();
              clearPluginMetadataLifecycleCaches();
              resetAgentRunRegistryForTest();
              await closeStateDatabaseForTest();
            }
          });
        },
        async () => {
          server.closeAllConnections();
          await reservation.releaseListener();
        },
        reservation.claim.release,
      );
    });
  },
);
