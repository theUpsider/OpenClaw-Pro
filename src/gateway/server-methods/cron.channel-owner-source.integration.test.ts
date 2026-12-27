import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import {
  bindCronManagementGrant,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import * as gatewayModule from "../../agents/tools/gateway.js";
import { resolveReplyCronChannelRequester } from "../../auto-reply/reply/get-reply-run.cron-requester.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../../channels/message-access/host-ingress.test-support.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CronScheduledToolCallerOrigin } from "../../cron/scheduled-tool-policy.js";
import type { CronService } from "../../cron/service.js";
import { loadCronStore } from "../../cron/store.js";
import type { CronJobCreate } from "../../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import type { CronAuthenticatedChannelRequester } from "../cron-creator-authority-grant.types.js";
import { decideChannelOwnerPrincipal } from "../operator-admission.js";
import { captureChannelOperatorRunAuthority } from "../operator-run-authority.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { callCron, createHistoryJob, createReadService } from "./cron-read.test-support.js";
import { cronAccountPolicy, requireRecord } from "./cron.validation.test-support.js";

const sessionKey = "agent:main:whatsapp:group:synthetic-thread";
const sessionId = "scheduled-policy-session";
const accountId = "test-account";
const cfg: OpenClawConfig = {
  agents: { entries: { main: { model: "openai/gpt-4.1" } } },
  commands: { ownerAllowFrom: ["whatsapp:owner-1"] },
};

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let stateDir: string | undefined;
let cron: CronService | undefined;

beforeEach(() => {
  stateDir = tempDirs.make("openclaw-scheduled-policy-adoption-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  setRuntimeConfigSnapshot(cfg);
  replaceSessionEntrySync(
    { sessionKey },
    { sessionId, updatedAt: 1, lifecycleRevision: "policy-adoption" },
  );
});

afterEach(async () => {
  cron?.stop();
  cron = undefined;
  if (stateDir) {
    await cleanupSessionStateForTest({ stateDir });
  }
  stateDir = undefined;
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function withAgentManagement<T>(
  run: (
    identity: AgentRuntimeIdentity,
    management: NonNullable<ReturnType<typeof bindCronManagementGrant>>,
    capability: NonNullable<ReturnType<typeof createCronCreatorAuthorityCapability>>,
  ) => Promise<T>,
  options: {
    account?: string;
    missing?: boolean;
    origin?: CronScheduledToolCallerOrigin;
    channel?: string;
    sessionKey?: string;
    channelRequester?: CronAuthenticatedChannelRequester;
  } = {},
): Promise<T> {
  const callerSessionKey = options.sessionKey ?? sessionKey;
  const channel = options.channel ?? "discord";
  const runId = "scheduled-policy-management";
  const operationalRunInstance = createOperationalRunInstanceRef(runId);
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  registerAgentRunContext(runId, { agentId: "main", sessionKey: callerSessionKey, sessionId });
  const identity: AgentRuntimeIdentity = {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: callerSessionKey,
    turnSourceChannel: channel,
    turnSourceAccountId: options.account ?? accountId,
    operationalRunInstance,
    delegatedAuthority: { kind: "local", ...authority },
  };
  try {
    const capability = expectDefined(
      createCronCreatorAuthorityCapability(
        runId,
        options.origin ?? { kind: "unknown" },
        options.missing ? undefined : { source: "channel-owner" },
        undefined,
        options.channelRequester,
      ),
      "current management capability",
    );
    return await runWithCronCreatorAuthorityCapability(capability, () =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: callerSessionKey,
          turnSourceChannel: channel,
          turnSourceAccountId: options.account ?? accountId,
          operationalRunInstance,
          approvalAuthority: authority,
        },
        () => run(identity, bindCronManagementGrant(runId)!, capability),
      ),
    );
  } finally {
    releaseAgentRunDelegatedAuthority(authority);
    clearAgentRunContext(runId);
  }
}

function createFixture() {
  const storePath = path.join(expectDefined(stateDir, "test state"), "cron", "jobs.json");
  const service = createReadService({
    storePath,
    cronEnabled: false,
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
  });
  cron = service;
  const context = createDirectChatContext({
    cron: service,
    cronStorePath: storePath,
    getRuntimeConfig: () => cfg,
    validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
  });
  const makeJob = (overrides: Partial<CronJobCreate>): CronJobCreate => ({
    ...createHistoryJob("main", sessionKey, "Scheduled account policy"),
    enabled: true,
    schedule: { kind: "every", everyMs: 3_600_000 },
    payload: { kind: "agentTurn", message: "Check status", toolsAllow: ["message"] },
    ...overrides,
  });
  return { storePath, service, context, makeJob };
}

it.each(["owner", "account", "thread", "guest", "changed tools", "transfer race"])(
  "WhatsApp %s",
  async (mode) => {
    const parentSessionKey = sessionKey;
    const callerKey = mode === "thread" ? parentSessionKey + "-other" : parentSessionKey;
    const missing = mode === "guest",
      account = mode === "account" ? "other" : accountId;
    const host = createHostIngressFixture("whatsapp", cfg);
    const senderId = missing ? "guest" : "owner-1";
    const msg = ingressMessage("whatsapp", callerKey, senderId, { accountId: account });
    const channelIngress = await host.ingress.resolveStable(
      ingressInput(msg, { identity: { authentication: "verified" } }),
    );
    const requester = resolveReplyCronChannelRequester(
      host.buildContext({ ...msg, channelIngress }),
      { channel: "whatsapp", senderId, accountId: account },
    );
    expect(Boolean(requester)).toBe(!missing);
    const facts = decideChannelOwnerPrincipal(cfg, {
      channelId: "whatsapp",
      accountId: account,
      senderId,
    });
    expect(Boolean(facts)).toBe(!missing);
    const admitted = facts
      ? captureChannelOperatorRunAuthority({ ...facts, getRuntimeConfig: () => cfg })
      : undefined;
    replaceSessionEntrySync(
      { sessionKey: parentSessionKey },
      { sessionId, updatedAt: 1, lifecycleRevision: "policy-recovery" },
    );
    const { storePath, service, context, makeJob } = createFixture();
    const owner = { agentId: "main", sessionKey: parentSessionKey, accountId };
    const policy = cronAccountPolicy(parentSessionKey, accountId);
    const toolsAllow = ["message"];
    const profileId = "gateway-owner";
    if (facts) {
      expect(facts.profileId).toBe(profileId);
    }
    const operatorSource = {
      kind: "gateway" as const,
      version: 1 as const,
      agentId: "main",
      sourceRunId: "test-source",
      snapshot: {
        profileId,
        scopes: ["operator.admin"],
        assignedRole: null,
        githubLogin: null,
        grant: null,
        aliasBindingIds: [],
        authPolicy: {
          generation: "" as const,
          grantGeneration: "fixture",
          role: "operator" as const,
          authMethod: "token" as const,
        },
        controlUiAdmin: true,
        localOperator: true,
        sourceIngress: "control-ui" as const,
      },
    };
    const created = await service.add(
      makeJob({
        owner,
        sessionKey: parentSessionKey,
        sessionTarget: "current",
        trigger: { script: "return {fire:false};" },
        payload: { kind: "agentTurn", message: "Read the saved checkpoint", toolsAllow },
      }),
      {
        scheduledToolPolicy: policy,
        operatorSource,
        createdActor: { type: "human", source: "profile", id: profileId },
      },
    );
    const before = expectDefined((await loadCronStore(storePath)).jobs[0], "initial job");
    expect(before.toolsAllowProvenance).toBeUndefined();
    expect(before).toMatchObject({
      ownerProfileId: profileId,
      operatorSource: { source: operatorSource },
      scheduledToolPolicy: policy,
    });

    if (mode === "transfer race") {
      const updateLocked = service.updateWithPrecondition.bind(service);
      vi.spyOn(service, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
        await service.update(created.id, { ownerProfileId: "other-profile" });
        expect((await loadCronStore(storePath)).jobs[0]?.pendingOwnerProfileId).toBe(
          "other-profile",
        );
        return updateLocked(...args);
      });
    }
    await withAgentManagement(
      async (identity) => {
        vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(
          async <T>(method: string, _options: unknown, params: unknown) => {
            const client = createSyntheticPluginRuntimeClient();
            client.internal = {
              ...client.internal,
              operatorRunAuthority: admitted,
              agentRuntimeIdentity: { ...identity, ...getGatewayToolCallerIdentity() },
            };
            const respond = await callCron(context, method, requireRecord(params, "Cron request"), {
              client,
            });
            const [ok, result, error] = expectDefined(respond.mock.calls[0], "response");
            if (!ok) {
              throw new Error(error?.message);
            }
            return result as T;
          },
        );
        const tool = createCronTool({
          runId: identity.operationalRunInstance.runId,
          agentSessionKey: callerKey,
          agentAccountId: account,
          creatorToolAllowlist: [...toolsAllow, "read"],
        });
        const update = tool.execute("reauthorize", {
          action: "update",
          jobId: created.id,
          job: { payload: { toolsAllow: mode === "changed tools" ? ["read"] : toolsAllow } },
        });
        if (mode === "guest") {
          await expect(update).rejects.toThrow(
            "Current authenticated requester authority is required to reauthorize this automation.",
          );
        } else if (mode === "changed tools") {
          await expect(update).rejects.toThrow(
            "The original authenticated authority could not be retained for this automation.",
          );
        } else if (mode === "transfer race") {
          await expect(update).rejects.toThrow(
            "This automation is paused until the new owner accepts it.",
          );
        } else {
          await update;
        }
      },
      {
        origin: { kind: "external", channel: "whatsapp" },
        channel: "whatsapp",
        sessionKey: callerKey,
        account,
        missing,
        channelRequester: missing ? undefined : requester,
      },
    );

    const persisted = (await loadCronStore(storePath)).jobs[0]!;
    expect(persisted.operatorSource).toEqual(before.operatorSource);
    expect(persisted).toMatchObject({
      owner,
      ownerProfileId: profileId,
      scheduledToolPolicy: policy,
      payload: before.payload,
    });
    expect(persisted.pendingOwnerProfileId).toBe(
      mode === "transfer race" ? "other-profile" : undefined,
    );
    if (mode === "guest" || mode === "changed tools" || mode === "transfer race") {
      expect(persisted.toolsAllowProvenance).toBeUndefined();
      return;
    }
    expect(persisted.toolsAllowProvenance).toEqual({
      version: 1,
      source: "authenticated-requester",
      callerOrigin: { kind: "external", channel: "whatsapp" },
      ...(mode === "owner" ? { channelRequester: requester } : {}),
    });
  },
);
