import { describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  replaceSessionEntry,
  resolveSessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDirectChatContext } from "../../gateway/server-chat.agent-events.test-helpers.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { steerActiveSessionWithOptionalDeliveryWait } from "../embedded-agent-runner/run/attempt-queue-message.js";
import type {
  EmbeddedAgentQueueHandle,
  EmbeddedAgentQueueMessageOptions,
} from "../embedded-agent-runner/runs.js";
import { clearTestEmbeddedRun as clearActiveEmbeddedRun } from "../embedded-agent-runner/runs.test-support.js";
import {
  createSessionsSendTestCaller,
  setSessionsSendTestActiveRun,
} from "../openclaw-tools.sessions-steering.test-support.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../sessions/session-manager.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";

registerAgentSessionLoopTestLifecycle();

const INTERNAL_DISPATCH_ERRORS = [
  "In-process gateway dispatch requires a gateway request scope",
  "Requester provenance requires trusted in-process Gateway dispatch",
];

const REQUESTER = "agent:main:dashboard:operator-source";
const REQUESTER_PARENT = "agent:main:dashboard:operator-parent";
const relations = {
  "own child": { agentId: "main", sessionKey: "agent:main:dashboard:operator-child" },
  parent: { agentId: "main", sessionKey: REQUESTER_PARENT },
  "same-agent other": { agentId: "main", sessionKey: "agent:main:dashboard:operator-other" },
  "other agent": { agentId: "worker", sessionKey: "agent:worker:main" },
} as const;

/**
 * A busy target joins through the operator-authorized in-process session
 * mutation (sessions.send). The sender either runs inside a Gateway request
 * scope or, like a tool run for a placed worker turn, carries only its own
 * admitted Gateway binding.
 */
describe("sessions_send to a busy session through the in-process operator dispatch", () => {
  it.each([
    ...(["request scope", "caller binding only"] as const).flatMap((sender) =>
      (Object.keys(relations) as Array<keyof typeof relations>).flatMap((relation) =>
        (["allowed", "denied"] as const)
          .filter((rule) => rule === "allowed" || relation === "other agent")
          .map((rule) => ({ sender, relation, rule })),
      ),
    ),
    // No Gateway binding at all: nothing may be delivered, and the tool says so.
    { sender: "unbound" as const, relation: "same-agent other" as const, rule: "allowed" as const },
  ])(
    "$sender sender to $relation ($rule): delivered once or refused by rule",
    async ({ sender, relation, rule }) => {
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: true },
        async (state) => {
          const target = relations[relation];
          const cfg = {
            agents: {
              ownership: "explicit",
              entries: {
                main: { tools: { agentToAgent: { send: rule === "allowed" ? ["worker"] : [] } } },
                worker: {},
              },
            },
            tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
          } satisfies OpenClawConfig;
          setRuntimeConfigSnapshot(cfg);
          setActivePluginRegistry(createSessionConversationTestRegistry());
          const sessionId = "operator-target-session";
          await replaceSessionEntry(
            { agentId: "main", sessionKey: REQUESTER },
            {
              sessionId: "operator-source-session",
              updatedAt: 1,
              ...(relation === "parent"
                ? { parentSessionKey: REQUESTER_PARENT, parentSessionId: sessionId }
                : {}),
            },
          );
          await replaceSessionEntry(
            { agentId: target.agentId, sessionKey: target.sessionKey },
            {
              sessionId,
              updatedAt: 1,
              ...(relation === "own child"
                ? {
                    spawnedBy: REQUESTER,
                    parentSessionKey: REQUESTER,
                    parentSessionId: "operator-source-session",
                  }
                : {}),
            },
          );
          const runtimeTarget = await resolveSessionTranscriptRuntimeTarget({
            agentId: target.agentId,
            sessionId,
            sessionKey: target.sessionKey,
          });
          const manager = await SessionManager.openAsync(runtimeTarget, state.workspaceDir);
          guardSessionManager(manager);
          const { session } = await createTestSession({ sessionManager: manager });
          const queued = vi.spyOn(session.agent, "admitSteeringMessage");
          const queueMessage = async (
            text: string,
            options?: EmbeddedAgentQueueMessageOptions,
            assertCurrent?: () => void,
          ) => {
            await steerActiveSessionWithOptionalDeliveryWait(
              session,
              text,
              options ?? {},
              target.sessionKey,
              () => {
                assertCurrent?.();
                return true;
              },
            );
          };
          const handle: EmbeddedAgentQueueHandle = {
            runId: "operator-target-run",
            queueMessage,
            isStreaming: () => true,
            isCompacting: () => false,
            abort: () => {},
            sourceReplyDeliveryMode: "message_tool_only",
            supportsTranscriptCommitWait: true,
            messageInjectionV2: { version: 2 as const, isAvailable: () => true, queueMessage },
          };
          await setSessionsSendTestActiveRun(sessionId, handle, target.sessionKey, REQUESTER, cfg);
          const instance = createOperationalRunInstanceRef("operator-source-run");
          const authority = claimAgentRunDelegatedAuthority(instance);
          // Resolution is read-only; the steer goes through the real in-process dispatch.
          const callGateway = vi
            .fn()
            .mockImplementation(async (request: Parameters<AgentToolGatewayRequestCaller>[0]) => {
              if (request.method !== "sessions.resolve") {
                throw new Error(`Unexpected Gateway dispatch: ${request.method}`);
              }
              return { key: target.sessionKey, agentId: target.agentId };
            });
          const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
          const message = `operator-guidance-${relation}`;
          const tool = createSessionsSendTool({
            config: cfg,
            agentSessionKey: REQUESTER,
            expectedTargetSessionId: sessionId,
            completionOwner: "caller",
            expectedTargetStorePath: runtimeTarget.storePath,
            callGateway,
          });
          const send = () =>
            withGatewayToolCallerIdentity(
              {
                ...createSessionsSendTestCaller(REQUESTER),
                // The worker tool runner binds the admitted Gateway on its caller.
                ...(sender === "caller binding only"
                  ? { gatewayContextResolver: () => context }
                  : {}),
                operatorAuthority: createTestOperatorAuthority({
                  profileId: "operator",
                  scopes: ["operator.write"],
                }),
                operationalRunInstance: instance,
                approvalAuthority: authority,
                receiptAuthority: () => {
                  if (!validateAgentRunDelegatedAuthority(authority)) {
                    throw new Error("agent tool caller authority is no longer active");
                  }
                },
              },
              () =>
                tool.execute("operator-send", {
                  sessionKey: target.sessionKey,
                  message,
                  mode: "steer",
                  timeoutSeconds: 0,
                }),
            );
          try {
            const pending =
              sender === "request scope"
                ? withPluginRuntimeGatewayRequestScope(
                    { context, isWebchatConnect: () => false },
                    send,
                  )
                : send();
            if (sender === "unbound") {
              const result = await pending;
              expect(result.details).toMatchObject({ status: "error" });
              expect(JSON.stringify(result)).toContain(
                "Nothing was delivered to the target session",
              );
              expect(queued).not.toHaveBeenCalled();
              return;
            }
            if (rule === "allowed") {
              streamMocks.streamSimple.mockImplementation(
                (model: Parameters<typeof createAssistant>[0]) =>
                  createAssistantResultStream(
                    createAssistant(model, [{ type: "text", text: "done" }]),
                  ),
              );
              await vi.waitFor(() => expect(queued).toHaveBeenCalled());
              await session.prompt("Consume accepted guidance.");
            }
            const result = await pending;
            const text = JSON.stringify(result);
            for (const internal of INTERNAL_DISPATCH_ERRORS) {
              expect(text).not.toContain(internal);
            }
            if (rule === "allowed") {
              expect(result.details).toMatchObject({
                status: "accepted",
                targetDisposition: "steered",
              });
              expect(queued).toHaveBeenCalledOnce();
            } else {
              expect(result.details).toMatchObject({ status: "forbidden" });
              expect(text).toContain("tools.agentToAgent.send");
              expect(queued).not.toHaveBeenCalled();
            }
            const reopened = await SessionManager.openAsync(runtimeTarget, state.workspaceDir);
            const delivered = reopened
              .buildSessionContext()
              .messages.filter(
                (entry) => entry.role === "user" && JSON.stringify(entry).includes(message),
              );
            expect(delivered).toHaveLength(rule === "allowed" ? 1 : 0);
          } finally {
            releaseAgentRunDelegatedAuthority(authority);
            clearActiveEmbeddedRun(sessionId, handle, target.sessionKey);
            session.dispose();
          }
        },
      );
    },
  );
});
