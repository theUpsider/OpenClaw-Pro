import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, onTestFinished, vi, type MockInstance } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { extractText } from "../../ui/src/lib/chat/message-extract.ts";
import { buildEmbeddedRunPayloads } from "../agents/embedded-agent-runner/run/payloads.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { getRuntimeConfig, type OpenClawConfig } from "../config/config.js";
import { loadTranscriptEventsSync } from "../config/sessions/session-accessor.js";
import * as transcriptTurns from "../config/sessions/session-accessor.sqlite-transcript-turn.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../talk/agent-consult-tool.js";
import type { RealtimeVoiceAgentConsultRunner } from "../talk/provider-types.js";
import * as sleep from "../utils/sleep.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { startOhrInboxForTest } from "./talk/detached-result-outbox.test-support.js";
import { createIdleRelayProvider, makeRelayTransport } from "./talk/relay/index.test-support.js";
import { closeRelaySession, flushTalkRealtimeRelayVoiceWrites } from "./talk/relay/operations.js";
import { createTalkRealtimeRelaySession } from "./talk/relay/session-create.js";
import { relaySessions } from "./talk/relay/state.js";
import { enqueueRelayVoiceTranscript } from "./talk/relay/voice.js";
import { rememberUnifiedTalkSession } from "./talk/session-registry.js";
import { prepareTalkSessionTarget } from "./talk/session-target.js";

export async function runTalkRelayCloseHistory(input: {
  disposition: "abort" | "detach" | undefined;
  afterFinal: boolean;
  spokenReplacement: boolean;
  pendingFollowUp: boolean;
  unknownAppendOutcome?: "before" | "after";
  scope: () => { agentId: string; sessionKey: string; sessionId: string; storePath: string };
  sessionKey: string;
  connectionId: string;
  context: GatewayRequestContext;
  runEmbeddedAgent: MockInstance<typeof import("../agents/embedded-agent.js").runEmbeddedAgent>;
  rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  waitForDispatchEnd: () => Promise<void>;
  drainPublications: () => Promise<void>;
  historyMessages: () => Promise<unknown[]>;
  liveMessages: () => unknown[];
  answer: string;
  args: Record<string, unknown>;
}) {
  const { scope, runEmbeddedAgent, rpc, answer, waitForDispatchEnd } = input;
  const { agentId, sessionId, storePath, sessionKey: canonicalKey } = scope();
  let modelStarted = createDeferred();
  let releaseModel = createDeferred();
  const finalCommitted = createDeferred();
  const spokenAnswer = "SPOKEN_DETACH_171310: The requested note is saved.";
  const followUpAnswer = "FOLLOWUP_DETACH_171310: The next requested note is saved.";
  let modelCalls = 0;
  runEmbeddedAgent.mockImplementation(async (params) => {
    const modelAnswer = modelCalls++ === 0 ? answer : followUpAnswer;
    await params.userTurnTranscriptRecorder?.persistApproved();
    await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
    params.onExecutionPhase?.({ phase: "model_call_started" });
    modelStarted.resolve();
    await releaseModel.promise;
    params.abortSignal?.throwIfAborted();
    const assistant = makeAgentAssistantMessage({ content: [{ type: "text", text: modelAnswer }] });
    assistant.usage = { ...assistant.usage, input: 10, totalTokens: 10 };
    guardSessionManager(SessionManager.open(scope()), {
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      runId: params.runId,
      prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
    }).appendMessage(assistant);
    finalCommitted.resolve();
    return {
      // Match the embedded runner's ownership receipt for the row just persisted.
      payloads: buildEmbeddedRunPayloads({
        assistantTexts: [modelAnswer],
        lastAssistant: assistant,
        assistantTranscriptOwned: true,
        sessionKey: canonicalKey,
      }),
      meta: { durationMs: 0 },
    };
  });
  const target = await prepareTalkSessionTarget(getRuntimeConfig(), input.sessionKey);
  const relay = createTalkRealtimeRelaySession({
    context: input.context,
    connId: input.connectionId,
    provider: createIdleRelayProvider(),
    providerConfig: {},
    controlSource: "transcript",
    sessionTarget: target,
    instructions: "Test relay",
    tools: [],
  });
  rememberUnifiedTalkSession(relay.relaySessionId, {
    kind: "realtime-relay",
    connId: input.connectionId,
    relaySessionId: relay.relaySessionId,
    sessionTarget: target,
  });
  const consult = (callId: string, consultArgs: Record<string, unknown>) =>
    rpc("talk.client.toolCall", {
      sessionKey: input.sessionKey,
      relaySessionId: relay.relaySessionId,
      voiceSessionId: relay.relaySessionId,
      callId,
      name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
      args: consultArgs,
    });
  const writeVoice = async (text: string) => {
    const owner = expectDefined(relaySessions.get(relay.relaySessionId), "live relay");
    expect(enqueueRelayVoiceTranscript(owner, "assistant", text)).toBe(true);
    await flushTalkRealtimeRelayVoiceWrites({
      relaySessionId: relay.relaySessionId,
      connId: input.connectionId,
    });
  };
  try {
    const ack = await consult("close-held-relay-consult", input.args);
    await Promise.race([
      modelStarted.promise,
      captureSessionControllerSettlement({
        scope: storePath,
        identities: [canonicalKey, sessionId],
        agentId,
      }),
    ]);
    const run = expectDefined(runEmbeddedAgent.mock.calls[0]?.[0], "relay model invocation");
    const signal = expectDefined(run.abortSignal, "relay run cancellation");
    expect(run).toMatchObject({ agentId, sessionId, sessionKey: canonicalKey });
    expect(signal.aborted).toBe(false);
    expect(ack.runId).toBe(run.runId);
    if (input.afterFinal) {
      releaseModel.resolve();
      await finalCommitted.promise;
      await waitForDispatchEnd();
    }
    if (input.pendingFollowUp) {
      modelStarted = createDeferred();
      releaseModel = createDeferred();
      await consult("pending-follow-up-consult", {
        question: "Save the next requested note.",
      });
      await modelStarted.promise;
      await writeVoice("Let me check the next note.");
      if (input.spokenReplacement) {
        releaseModel.resolve();
        await waitForDispatchEnd();
      }
    }
    if (input.spokenReplacement) {
      await writeVoice(spokenAnswer);
    }
    const transcriptBeforeClose = loadTranscriptEventsSync(scope());
    if (input.unknownAppendOutcome) {
      const append = transcriptTurns.appendExpectedSessionTranscriptTurn;
      const injected = vi
        .spyOn(transcriptTurns, "appendExpectedSessionTranscriptTurn")
        .mockImplementationOnce(async (...params) => {
          if (input.unknownAppendOutcome === "after") {
            await append(...params);
          }
          throw new SqliteWorkerError("Detached answer outcome unknown", "outcome-unknown");
        });
      const delay = vi.spyOn(sleep, "sleep").mockResolvedValue();
      onTestFinished(() => {
        injected.mockRestore();
        delay.mockRestore();
      });
    }
    await rpc("talk.session.close", {
      sessionId: relay.relaySessionId,
      ...(input.disposition ? { disposition: input.disposition } : {}),
    });
    const detached = input.disposition !== "abort";
    expect(signal.aborted).toBe(!detached);
    releaseModel.resolve();
    await waitForDispatchEnd();
    await input.drainPublications();
    const expectedAnswers = [
      ...(input.spokenReplacement ? [spokenAnswer] : []),
      ...(detached ? [answer] : []),
      ...(input.pendingFollowUp ? [followUpAnswer] : []),
    ];
    expect(
      (await input.historyMessages())
        .map(extractText)
        .filter((text) => text === answer || text === spokenAnswer || text === followUpAnswer),
    ).toEqual(expectedAnswers);
    const transcriptAfterClose = loadTranscriptEventsSync(scope());
    expect(transcriptAfterClose.slice(0, transcriptBeforeClose.length)).toEqual(
      transcriptBeforeClose,
    );
    const stored = transcriptAfterClose.flatMap((event) => {
      const message = asOptionalRecord(asOptionalRecord(event)?.message);
      return message && extractText(message) === answer ? [message] : [];
    });
    expect(stored.map(extractText)).toEqual(
      detached ? (input.afterFinal ? [answer, answer] : [answer]) : [],
    );
    if (detached) {
      expect(input.liveMessages().map(extractText)).toContain(answer);
      expect(stored.at(-1)?.display).toBeUndefined();
      if (input.afterFinal) {
        expect(stored[0]).toMatchObject({ display: false, usage: { input: 10, totalTokens: 10 } });
        expect(stored[1]?.excludeFromContext).toBe(true);
        expect(stored[1]?.usage).toBeUndefined();
      }
    }
  } finally {
    const active = relaySessions.get(relay.relaySessionId);
    if (active) {
      await closeRelaySession(active, "completed");
    }
    releaseModel.resolve();
  }
}

/**
 * Late consult answers and the bound device's Ohr inbox. Client tool calls and native provider
 * delegations share one publisher: a committed answer that was never handed to speech is
 * offered exactly once when the relay detaches; spoken, aborted, unbound, or unpersisted
 * answers are not offered.
 */
export async function runTalkRelayDetachedInboxDelivery(input: {
  scenario:
    | "detach"
    | "abort"
    | "unbound"
    | "unspoken-final"
    | "spoken-final"
    | "unpersisted-final"
    | "native";
  scope: () => { agentId: string; sessionKey: string; sessionId: string; storePath: string };
  sessionKey: string;
  connectionId: string;
  context: GatewayRequestContext;
  runEmbeddedAgent: MockInstance<typeof import("../agents/embedded-agent.js").runEmbeddedAgent>;
  rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  waitForDispatchEnd: () => Promise<void>;
  drainPublications: () => Promise<void>;
  answer: string;
  args: Record<string, unknown>;
}) {
  const { scope, runEmbeddedAgent, rpc, answer, context, scenario } = input;
  const deviceId = "ohr-device-1";
  const callId = "blocked-ohr-consult";
  const inbox = await startOhrInboxForTest(scenario === "detach" ? ["drop-ack", 200] : []);
  const getConfig = context.getRuntimeConfig;
  let derived: [OpenClawConfig, OpenClawConfig] | undefined;
  // Only the sink is added; keep one derived object per base config for identity readers.
  context.getRuntimeConfig = () => {
    const base = getConfig();
    if (derived?.[0] !== base) {
      const ohrInbox = { url: inbox.url, token: "ohr-inbox-secret" };
      derived = [base, { ...base, talk: { ...base.talk, ohrInbox } }];
    }
    return derived[1];
  };
  const warn = vi.spyOn(context.logGateway, "warn");
  const modelStarted = createDeferred();
  const releaseModel = createDeferred();
  const finalCommitted = createDeferred();
  runEmbeddedAgent.mockImplementation(async (params) => {
    await params.userTurnTranscriptRecorder?.persistApproved();
    await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
    params.onExecutionPhase?.({ phase: "model_call_started" });
    modelStarted.resolve();
    await releaseModel.promise;
    params.abortSignal?.throwIfAborted();
    const assistant = makeAgentAssistantMessage({ content: [{ type: "text", text: answer }] });
    if (scenario === "unpersisted-final") {
      // Display preparation runs before the write; the durable append then fails.
      params.prepareAssistantTranscriptMessage?.(assistant, answer);
      throw new Error("Synthetic transcript append failure");
    }
    guardSessionManager(SessionManager.open(scope()), {
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      runId: params.runId,
      prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
    }).appendMessage(assistant);
    finalCommitted.resolve();
    return {
      payloads: buildEmbeddedRunPayloads({
        assistantTexts: [answer],
        lastAssistant: assistant,
        assistantTranscriptOwned: true,
        sessionKey: scope().sessionKey,
      }),
      meta: { durationMs: 0 },
    };
  });
  const target = await prepareTalkSessionTarget(getRuntimeConfig(), input.sessionKey);
  let nativeConsult: RealtimeVoiceAgentConsultRunner | undefined;
  const relay = createTalkRealtimeRelaySession({
    context,
    connId: input.connectionId,
    ...(scenario === "unbound" ? {} : { deviceId }),
    provider: createIdleRelayProvider((request) => {
      nativeConsult = request.runAgentConsult;
      return makeRelayTransport();
    }),
    providerConfig: {},
    controlSource: scenario === "native" ? "delegation" : "transcript",
    sessionTarget: target,
    instructions: "Test relay",
    tools: [],
  });
  rememberUnifiedTalkSession(relay.relaySessionId, {
    kind: "realtime-relay",
    connId: input.connectionId,
    relaySessionId: relay.relaySessionId,
    sessionTarget: target,
  });
  let nativeResult: Promise<unknown> | undefined;
  try {
    let runId: unknown;
    if (scenario === "native") {
      const runAgentConsult = expectDefined(nativeConsult, "native provider consult");
      nativeResult = runAgentConsult({ prompt: "Summarize the report." });
      void nativeResult.catch(() => undefined);
      await modelStarted.promise;
      runId = runEmbeddedAgent.mock.calls[0]?.[0]?.runId;
    } else {
      const ack = await rpc("talk.client.toolCall", {
        sessionKey: input.sessionKey,
        relaySessionId: relay.relaySessionId,
        voiceSessionId: relay.relaySessionId,
        callId,
        name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
        args: input.args,
      });
      await modelStarted.promise;
      runId = ack.runId;
    }
    if (scenario === "unspoken-final" || scenario === "spoken-final") {
      releaseModel.resolve();
      await finalCommitted.promise;
      await input.waitForDispatchEnd();
      if (scenario === "spoken-final") {
        // The provider accepts the final tool result: the answer was handed to speech.
        await rpc("talk.session.submitToolResult", {
          sessionId: relay.relaySessionId,
          callId,
          result: { text: answer },
        });
      }
    }
    await rpc("talk.session.close", {
      sessionId: relay.relaySessionId,
      disposition: scenario === "abort" ? "abort" : "detach",
    });
    releaseModel.resolve();
    if (nativeResult) {
      await expect(nativeResult).resolves.toEqual({ text: answer });
    }
    await input.waitForDispatchEnd();
    await input.drainPublications();
    if (!["detach", "unspoken-final", "native"].includes(scenario)) {
      // Offers start as soon as a final commits; allow any stray request to arrive.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(inbox.requests).toEqual([]);
      return;
    }
    await Promise.race([inbox.acknowledged, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    const sent = scenario === "detach" ? 2 : 1;
    const keys = inbox.requests.map((request) => request.headers["idempotency-key"]);
    expect(keys).toHaveLength(sent);
    expect(new Set(keys).size).toBe(1);
    for (const request of inbox.requests) {
      expect(request.headers).toMatchObject({
        "x-device-id": deviceId,
        authorization: "Bearer ohr-inbox-secret",
      });
    }
    expect([...inbox.stored.values()]).toEqual([
      expect.objectContaining({
        deviceId,
        sessionKey: target.canonicalKey,
        runId,
        kind: "result",
        text: answer,
      }),
    ]);
    // Acknowledged entries leave the outbox: no further offers after a retry window.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(inbox.requests).toHaveLength(sent);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/ohr-inbox-secret|127\.0\.0\.1/u);
  } finally {
    releaseModel.resolve();
    await nativeResult?.catch(() => undefined);
    const active = relaySessions.get(relay.relaySessionId);
    if (active) {
      await closeRelaySession(active, "completed");
    }
    warn.mockRestore();
    context.getRuntimeConfig = getConfig;
    await inbox.close();
  }
}
