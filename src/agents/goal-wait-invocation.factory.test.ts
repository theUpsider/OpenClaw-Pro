// goal_wait eligibility through the real tool factories: the embedded attempt
// preparation and the native harness (Codex) host tool surface. Every top-level
// turn on the session that owns the goal can wait, whatever started it; spawned
// runs, isolated cron runs and runs without trustworthy facts cannot.
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { disposeGoalWaitTimers, peekGoalWaitTimer } from "../auto-reply/reply/goal-wait.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetAgentRunRegistryForTest } from "../infra/agent-run-registry.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
  type AdmittedRunContext,
} from "./admitted-run-context.js";
import { createAttemptSetupFixture } from "./embedded-agent-runner/run/attempt-setup.test-support.js";
import { prepareEmbeddedAttemptToolBase } from "./embedded-agent-runner/run/attempt-tool-prepare.js";
import type { EmbeddedRunAttemptInternalParams } from "./embedded-agent-runner/run/internal-params.js";
import { createAdmittedHostCapabilityTestFixture } from "./harness/host-capability.test-support.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import type { AnyAgentTool } from "./tools/common.js";

const tempDirs = useSessionStoreTempDirs((cleanup) => afterAll(cleanup), "openclaw-goal-wait-");
afterAll(() => disposeGoalWaitTimers());

type RunFacts = {
  sessionKey: string;
  trigger?: EmbeddedRunTrigger;
  spawnedBy?: string;
  admissionSource?: AdmittedRunContext["admissionSource"];
};

async function seedGoalSession(sessionKey: string) {
  const template = path.join(tempDirs.make(), "{agentId}", "sessions.json");
  const storePath = resolveSessionStorePathCore(template, { agentId: "main" });
  await upsertSessionEntryCore({ storePath, sessionKey }, {
    sessionId: "sess-main",
    createdAt: 1,
    updatedAt: 1,
    totalTokens: 10,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    goal: {
      schemaVersion: 1,
      id: "goal-1",
      objective: "ship",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      tokenStart: 0,
      tokenStartFresh: true,
      tokensUsed: 0,
      continuationTurns: 0,
    },
  } as SessionEntry);
  const config = {
    session: { store: template },
    agents: { entries: { main: {} }, defaults: { experimental: { goalWait: true } } },
    tools: { profile: "coding" },
  } as OpenClawConfig;
  return { config, readWait: () => loadSessionEntry({ storePath, sessionKey })?.goal?.wait };
}

async function callGoalWait(tools: readonly AnyAgentTool[], callId: string) {
  const tool = tools.find((candidate) => candidate.name === "goal_wait");
  if (!tool) {
    throw new Error("goal_wait is not on the tool surface");
  }
  const result = await tool.execute(callId, { seconds: 900, reason: `waiting (${callId})` });
  return result.details as { status: string; code?: string };
}

const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => disposeGoalWaitTimers());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
  clearRuntimeConfigSnapshot();
  resetAgentRunRegistryForTest();
});

async function embeddedTools(facts: RunFacts, config: OpenClawConfig, runId: string) {
  setRuntimeConfigSnapshot(config);
  const admission = prepareAgentRunAdmission({
    cfg: config,
    admissionSource: facts.admissionSource,
    facts: {
      runId,
      agentId: "main",
      ingress: { kind: "system", boundary: "test", state: "present" },
    },
    operationalRunInstance: createOperationalRunInstanceRef(runId),
  });
  cleanups.push(() => admission.close());
  const attempt = {
    config,
    runId,
    sessionId: "sess-main",
    sessionKey: facts.sessionKey,
    trigger: facts.trigger,
    spawnedBy: facts.spawnedBy,
    provider: "openai",
    modelId: "gpt-5.4",
    model: makeProviderModelFixture({
      id: "gpt-5.4",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    }),
    authProfileStore: { version: 1, profiles: {} },
    admittedRunContext: await admission.admit("embedded"),
  } as EmbeddedRunAttemptInternalParams;
  const prepared = await prepareEmbeddedAttemptToolBase({
    attempt,
    agentDir: "/tmp/openclaw-goal-wait-agent",
    setup: createAttemptSetupFixture({ sandboxSessionKey: facts.sessionKey }),
    markCoreToolStage: () => {},
    onYield: async () => {},
    runAbortController: new AbortController(),
    runTrace: { traceId: "1234567890abcdef1234567890abcdef" },
    skillUsagePaths: [],
    skillsSnapshot: undefined,
    codeModeSkills: [],
    toolSearchCatalogExecutor: async () => ({ content: [], details: {} }),
  });
  cleanups.push(() => prepared.toolSurfaceRuntime.cleanup());
  cleanups.push(() => prepared.releaseTools("test-complete"));
  return prepared.toolsRaw;
}

async function harnessTools(
  facts: RunFacts,
  config: OpenClawConfig,
  runId: string,
  pluginOptions: { goalWaitInvocation?: "conversation" } = {},
) {
  const fixture = await createAdmittedHostCapabilityTestFixture(
    {
      runId,
      agentId: "main",
      config,
      sessionKey: facts.sessionKey,
      trigger: facts.trigger,
      spawnedBy: facts.spawnedBy,
    },
    { admissionSource: facts.admissionSource },
  );
  cleanups.push(() => fixture.closeAdmission());
  cleanups.push(() => fixture.closeHost());
  const tools = await fixture.hostCapabilities.createToolSurfaceAsync?.({
    config,
    sessionKey: facts.sessionKey,
    ...pluginOptions,
  });
  return tools ?? [];
}

const allowed: Array<[string, Omit<RunFacts, "sessionKey">]> = [
  ["a user turn", { trigger: "user" }],
  // Goal continuations are queued follow-ups and run with the user trigger.
  ["a goal continuation", { trigger: "user" }],
  ["a session event wake", { trigger: "event" }],
  ["a scheduled-origin successor", { trigger: "event", admissionSource: "requester-schedule" }],
  ["a heartbeat automation", { trigger: "cron", admissionSource: "operator-schedule" }],
  ["an in-session automation", { trigger: "cron", admissionSource: "requester-schedule" }],
];

const refused: Array<[string, RunFacts]> = [
  ["a spawned run", { sessionKey: "agent:main:main", trigger: "user", spawnedBy: "agent:main:x" }],
  [
    "a scheduled spawn",
    {
      sessionKey: "agent:main:main",
      trigger: "cron",
      admissionSource: "operator-schedule",
      spawnedBy: "agent:main:x",
    },
  ],
  [
    "an isolated cron run",
    {
      sessionKey: "agent:main:cron:job-1:run:r1",
      trigger: "cron",
      admissionSource: "operator-schedule",
    },
  ],
  ["a scheduler run without its admission", { sessionKey: "agent:main:main", trigger: "cron" }],
  ["a compaction overflow run", { sessionKey: "agent:main:main", trigger: "overflow" }],
  ["a manual internal run", { sessionKey: "agent:main:main", trigger: "manual" }],
  ["a run without a trigger", { sessionKey: "agent:main:main" }],
];

describe.each([
  ["embedded attempt", embeddedTools],
  ["native harness host", harnessTools],
] as const)("goal_wait eligibility through the %s tool factory", (_label, buildTools) => {
  it.each(allowed)("lets %s on the goal-owning session wait", async (name, facts) => {
    const sessionKey = "agent:main:main";
    const { config, readWait } = await seedGoalSession(sessionKey);
    const tools = await buildTools({ sessionKey, ...facts }, config, `run-${name}`);

    expect(await callGoalWait(tools, name)).toMatchObject({ status: "waiting" });
    expect(readWait()?.reason).toBe(`waiting (${name})`);
    expect(peekGoalWaitTimer(sessionKey)).toBe(readWait()?.untilMs);
  });

  it.each(refused)("refuses %s and stores nothing", async (name, facts) => {
    const { config, readWait } = await seedGoalSession(facts.sessionKey);
    const tools = await buildTools(facts, config, `run-${name}`);

    expect(await callGoalWait(tools, name)).toMatchObject({
      status: "error",
      code: "goal-wait-unwakeable-run",
    });
    expect(readWait()).toBeUndefined();
    expect(peekGoalWaitTimer(facts.sessionKey)).toBeUndefined();
  });
});

it("ignores a plugin-supplied classification on the native harness host", async () => {
  const sessionKey = "agent:main:main";
  const { config, readWait } = await seedGoalSession(sessionKey);
  const tools = await harnessTools(
    { sessionKey, trigger: "user", spawnedBy: "agent:main:x" },
    config,
    "run-plugin-claim",
    { goalWaitInvocation: "conversation" },
  );

  expect(await callGoalWait(tools, "plugin-claim")).toMatchObject({
    code: "goal-wait-unwakeable-run",
  });
  expect(readWait()).toBeUndefined();
});
