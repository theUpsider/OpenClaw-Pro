import { setTimeout as wait } from "node:timers/promises";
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
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import { loadTranscriptEventsSync } from "../config/sessions/session-accessor.js";
import * as transcriptTurns from "../config/sessions/session-accessor.sqlite-transcript-turn.js";
import * as transcriptEvents from "../config/sessions/session-transcript-events.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import * as pluginStateStore from "../plugin-state/plugin-state-store.js";
import {
  createCorePluginStateKeyedStore,
  resetPluginStateStoreForTests,
} from "../plugin-state/plugin-state-store.js";
import type { RealtimeVoiceProviderPlugin } from "../plugins/types.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import * as rpcSources from "../sessions/session-controller.rpc-sources.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../talk/agent-consult-tool.js";
import * as sleep from "../utils/sleep.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import * as outbox from "./talk/detached-result-outbox.js";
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

/** Scenarios for late consult answers and the bound device's Ohr inbox; values are deliveries. */
export const TALK_RELAY_INBOX_SCENARIOS = {
  // Final after a detaching close; the first acknowledgment is lost, so the key is sent twice.
  detach: 2,
  abort: 0,
  // The abort's intent delete fails: close waits for it and reports the failure.
  "abort-release-failure": 0,
  // As above, but the delete fails at once while the provider is still closing: close reports
  // the failure once it settles, and the Gateway sees no unhandled rejection meanwhile.
  "abort-early-release-failure": 0,
  // The final is committed but unpublished when the abort comes, and the controller refuses
  // to cancel the run, as it does once finalization froze cancellation. The run was not
  // cancelled, so it keeps its intent and its settled history read offers the answer.
  "refused-abort": 1,
  // As above, but the controller accepts the abort: the cancellation finds the saved final in
  // the history, so the abort close offers it instead of releasing its intent.
  "accepted-abort-unpublished-final": 1,
  // A steered run commits two answers while the relay is open: one entry carries both.
  "steered-finals": 1,
  // As above, both committed after a detaching close: the first offer must not end tracking.
  "steered-finals-after-close": 1,
  unbound: 0,
  // Final committed while open, never submitted to the provider. Close waits for the durable
  // write.
  "unsubmitted-final": 1,
  // The provider accepted the final tool result; acceptance is no proof of speech.
  "submitted-final": 1,
  // The provider queued the result across a reconnect, then closed and dropped the queue.
  "queued-final": 1,
  // The relay's speech prompt has no delivery confirmation, so the answer keeps its fallback.
  "forced-prompted": 1,
  // The provider's own consult call joined the forced one and accepted the full result;
  // acceptance is no proof of speech.
  "forced-native": 1,
  // The provider has no user-message input, so the forced speech prompt never went out.
  "forced-unspoken": 1,
  // A suppressed forced final never counts as spoken, even when an aliased native call on a
  // provider without suppression may still voice it.
  "forced-suppressed": 1,
  // The final commits while close is still running; close waits for its durable write.
  "final-during-close": 1,
  // A same-run final with this conversation's key and window but from another store.
  "foreign-store": 1,
  // Shutdown stops the outbox and the answer's own write fails; a real restart recovers it
  // from the run's durable intent and committed transcript final, once.
  "write-failure-restart": 1,
  // The run's append of its final fails after detach: the answer it staged is still offered,
  // once, and its tracking ends with the run.
  "unpersisted-final": 1,
  // The final is durably appended but its publication fails, so the run settles without a
  // final notification; its history still holds the answer.
  "unpublished-final": 1,
  // As above, then the Gateway restarts while the relay is open: recovery finds the answer.
  "unpublished-final-restart": 1,
  // The final's publication fails and its window cannot be read when the run settles, so the
  // intent stays; a restart that reads the window offers the answer once.
  "unreadable-final-restart": 1,
  // A same-run final from another conversation must not be taken for this run's answer.
  "foreign-final": 1,
  // Native delegation final after a detaching close.
  native: 1,
  // Native result returned while open for the provider to write to its socket; a socket write
  // is no proof of speech.
  "native-written": 1,
  // A final cut off at its output limit still carries the text the runner delivers.
  "length-final": 1,
  // The final's publication fails and the settled run's history read is still running when an
  // abort closes the relay. The abort cancels only consults still running, so the read offers it.
  "unpublished-final-abort": 1,
  // As above, but the read fails: the intent outlives the abort, and a restart offers it once.
  "unreadable-final-abort-restart": 1,
  // A continuity reset detaches the running consult without cancelling it. A later abort no
  // longer owns it, so the run keeps going and its final is offered.
  "reset-abort": 1,
  // A continuous-output provider ends the session when the client cancels output. The older,
  // spoken answer keeps its fallback; the newer consult is cancelled, and its final, committed
  // after the cancellation, is never offered, also not after a restart.
  "cancel-output": 1,
  // As above on a provider that cancels one response: the session stays open, and its detaching
  // close offers the older answer, never the cancelled consult's final.
  "cancel-turn": 1,
  // Like Google Live, the provider cancels the consult's tool call. The consult is cancelled,
  // and its final, committed after the cancellation, is never offered, also not at detach.
  "provider-cancel": 0,
  // As above, but the cancellation's intent delete is held and then fails: a detaching close
  // waits for it, and the failure only warns.
  "provider-cancel-release-failure": 0,
  // The run's delivery intent cannot be recorded, so the consult is refused before it runs.
  "native-intent-write-failure": 0,
} as const;

/**
 * Late consult answers and the bound device's Ohr inbox. Client tool calls, forced consults,
 * and native provider delegations share one publisher: a committed answer of this conversation
 * is offered exactly once when the relay detaches, also when the provider already received it;
 * aborted, unbound, or unpersisted answers are not offered.
 */
export async function runTalkRelayDetachedInboxDelivery(input: {
  scenario: keyof typeof TALK_RELAY_INBOX_SCENARIOS;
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
  const native = scenario === "native" || scenario.startsWith("native-");
  const forced = scenario.startsWith("forced-");
  const forcedNative = scenario === "forced-suppressed" || scenario === "forced-native";
  const cancelOutput = scenario === "cancel-output" || scenario === "cancel-turn";
  const abort = [
    "abort",
    "unpublished-final-abort",
    "unreadable-final-abort-restart",
    "reset-abort",
    "refused-abort",
    "accepted-abort-unpublished-final",
  ].includes(scenario);
  const releaseFailure =
    scenario === "abort-release-failure" || scenario === "abort-early-release-failure";
  const deleteFailure = releaseFailure || scenario === "provider-cancel-release-failure";
  const providerCancel = scenario.startsWith("provider-cancel");
  // The run finishes committing its final only once the test released it.
  const heldFinalization =
    scenario === "refused-abort" || scenario === "accepted-abort-unpublished-final";
  const steered = scenario.startsWith("steered-");
  const steeredAnswer = "STEERED_FIRST_171310: The first requested note is saved.";
  // One entry per run carries every answer the run committed, in order.
  const expectedText = steered ? `${steeredAnswer}\n\n${answer}` : answer;
  const unreadable = scenario.startsWith("unreadable-final");
  const unpublished = unreadable || scenario.startsWith("unpublished-final");
  const finalBeforeClose =
    [
      "unsubmitted-final",
      "submitted-final",
      "queued-final",
      "forced-prompted",
      "forced-native",
      "forced-unspoken",
      "forced-suppressed",
      "native-written",
      "cancel-output",
      "cancel-turn",
      "steered-finals",
    ].includes(scenario) || unpublished;
  const holdRecord = scenario === "unsubmitted-final" || scenario === "final-during-close";
  let callId = "blocked-ohr-consult";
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
  const broadcast = vi.spyOn(context, "broadcastToConnIds");
  // Holds the outbox write open, so a close that returns early is observable.
  const releaseRecord = createDeferred();
  const recordStarted = createDeferred();
  const enqueue = outbox.enqueueDetachedTalkResult;
  const record = vi
    .spyOn(outbox, "enqueueDetachedTalkResult")
    .mockImplementation(async (...args) => {
      recordStarted.resolve();
      if (holdRecord) {
        await releaseRecord.promise;
      }
      return await enqueue(...args);
    });
  // Once enabled, answer writes fail at the state store until the restart restores them.
  let writesFail = false;
  const writeFailed = createDeferred();
  // The cancellation's intent delete fails: held open first, or at once in the early variant.
  let deletesFail = deleteFailure;
  const deleteStarted = createDeferred();
  const releaseDelete = createDeferred();
  if (scenario === "abort-early-release-failure") {
    releaseDelete.resolve();
  }
  // An early release failure is unhandled if nothing observes it until close settles.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const createStore = pluginStateStore.createCorePluginStateKeyedStore;
  const stateStore =
    scenario === "write-failure-restart" || deleteFailure
      ? vi
          .spyOn(pluginStateStore, "createCorePluginStateKeyedStore")
          .mockImplementation(<T>(options: Parameters<typeof createStore>[0]) => {
            const store = createStore<T>(options);
            return {
              ...store,
              register: async (...write: Parameters<typeof store.register>) => {
                if (writesFail) {
                  writeFailed.resolve();
                  throw new Error("Synthetic state write failure");
                }
                return await store.register(...write);
              },
              delete: async (...write: Parameters<typeof store.delete>) => {
                if (deletesFail && options.ownerId === "core:talk-ohr-inbox") {
                  deleteStarted.resolve();
                  await releaseDelete.promise;
                  throw new Error("Synthetic state delete failure");
                }
                return await store.delete(...write);
              },
            };
          })
      : undefined;
  // Every transcript window of this conversation fails to load until the restart.
  let transcriptUnreadable = unreadable;
  const loadEvents = transcriptEvents.loadSessionTranscriptEvents;
  // The settled run's history read is held open until the close returned.
  const readStarted = createDeferred();
  const releaseRead = createDeferred();
  const readFinal = outbox.readDetachedTalkResultFinals;
  const heldRead =
    scenario === "unpublished-final-abort"
      ? vi
          .spyOn(outbox, "readDetachedTalkResultFinals")
          .mockImplementation(async (...args: Parameters<typeof readFinal>) => {
            readStarted.resolve();
            await releaseRead.promise;
            return await readFinal(...args);
          })
      : undefined;
  const transcriptRead = transcriptUnreadable
    ? vi
        .spyOn(transcriptEvents, "loadSessionTranscriptEvents")
        .mockImplementation(async (...args: Parameters<typeof loadEvents>) => {
          if (transcriptUnreadable) {
            throw new Error("Synthetic transcript read failure");
          }
          return await loadEvents(...args);
        })
    : undefined;
  const intentWrite =
    scenario === "native-intent-write-failure"
      ? vi
          .spyOn(outbox, "recordDetachedTalkResultIntent")
          .mockRejectedValue(new Error("Synthetic state write failure"))
      : undefined;
  // The final's durable append succeeds, then its publication fails, so no listener hears it.
  const publish = sessionAccessor.publishTranscriptUpdate;
  const publication =
    unpublished || heldFinalization
      ? vi
          .spyOn(sessionAccessor, "publishTranscriptUpdate")
          .mockImplementation(async (...args: Parameters<typeof publish>) => {
            if (extractText(args[1]?.message) === answer) {
              throw new Error("Synthetic transcript publication failure");
            }
            return await publish(...args);
          })
      : undefined;
  // The test Gateway runs no sidecars; this stands in for the Gateway's running outbox.
  let runningOutbox = outbox.startDetachedTalkResultOutbox({
    getConfig: context.getRuntimeConfig,
    warn: () => {},
  });
  const providerClosed = createDeferred();
  const modelStarted = createDeferred();
  const releaseModel = createDeferred();
  const finalCommitted = createDeferred();
  const releaseFinalization = createDeferred();
  let refusal: MockInstance<typeof rpcSources.requestRpcSourceCancellation> | undefined;
  // The second consult of "cancel-output": the newer round the cancellation aborts.
  const newRoundStarted = createDeferred();
  const releaseNewRound = createDeferred();
  const newRoundCommitted = createDeferred();
  let newRoundSignal: AbortSignal | undefined;
  let runSignal: AbortSignal | undefined;
  runEmbeddedAgent.mockImplementation(async (params) => {
    const newRound = cancelOutput && runEmbeddedAgent.mock.calls.length > 1;
    await params.userTurnTranscriptRecorder?.persistApproved();
    await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
    params.onExecutionPhase?.({ phase: "model_call_started" });
    if (newRound) {
      newRoundSignal = params.abortSignal;
      newRoundStarted.resolve();
      // Its reply races the cancellation and commits anyway.
      await releaseNewRound.promise;
    } else {
      runSignal = params.abortSignal;
      modelStarted.resolve();
      await releaseModel.promise;
      // A provider-cancelled consult's reply races the cancellation and commits anyway.
      if (!providerCancel) {
        params.abortSignal?.throwIfAborted();
      }
    }
    const assistant = makeAgentAssistantMessage({
      content: [{ type: "text", text: newRound ? "CANCELLED ROUND" : answer }],
      ...(scenario === "length-final" ? { stopReason: "length" as const } : {}),
    });
    if (scenario === "unpersisted-final") {
      // Display preparation runs before the write; the durable append then fails.
      params.prepareAssistantTranscriptMessage?.(assistant, answer);
      throw new Error("Synthetic transcript append failure");
    }
    const transcript = guardSessionManager(SessionManager.open(scope()), {
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      runId: params.runId,
      prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
    });
    if (steered) {
      // Steering made the run answer once more before its last answer.
      transcript.appendMessage(
        makeAgentAssistantMessage({ content: [{ type: "text", text: steeredAnswer }] }),
      );
    }
    transcript.appendMessage(assistant);
    (newRound ? newRoundCommitted : finalCommitted).resolve();
    if (heldFinalization) {
      // The run stays registered with its final committed until the abort was decided.
      await releaseFinalization.promise;
    }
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
  let bridgeRequest: Parameters<RealtimeVoiceProviderPlugin["createBridge"]>[0] | undefined;
  // Like Google Live during a reconnect, the provider queues the result instead of sending it.
  const queuedResults: unknown[] = [];
  const transport = makeRelayTransport({
    ...(scenario === "queued-final"
      ? {
          submitToolResult: vi.fn((_callId: string, result: unknown) => {
            queuedResults.push(result);
          }),
        }
      : {}),
    ...(scenario === "forced-unspoken" ? {} : { sendUserMessage: vi.fn() }),
    ...(forcedNative ? { supportsToolResultSuppression: false } : {}),
    // Holds the provider close open, so a final can commit or a delete fail while close runs.
    ...(scenario === "final-during-close" || scenario === "abort-early-release-failure"
      ? { close: vi.fn(() => providerClosed.promise) }
      : {}),
    // Like Google Live: the provider's own consult call opens its output turn.
    ...(providerCancel ? { announcesResponseStart: false } : {}),
    // Like GPT-Live: output cannot be cancelled per response, so cancelOutput ends the session.
    ...(scenario === "cancel-output" ? { outputAudioMode: "continuous" as const } : {}),
    // Like Google Live: output opens its own turn, and the provider confirms a cancelled response.
    ...(scenario === "cancel-turn"
      ? {
          announcesResponseStart: false,
          handleBargeIn: vi.fn(() =>
            bridgeRequest?.onEvent?.({ direction: "server", type: "response.cancelled" }),
          ),
        }
      : {}),
  });
  const relay = createTalkRealtimeRelaySession({
    context,
    connId: input.connectionId,
    ...(scenario === "unbound" ? {} : { deviceId }),
    provider: createIdleRelayProvider((request) => {
      bridgeRequest = request;
      return transport;
    }),
    providerConfig: {},
    controlSource: native ? "delegation" : "transcript",
    ...(forced ? { forceAgentConsultOnFinalTranscript: true } : {}),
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
  const session = expectDefined(relaySessions.get(relay.relaySessionId), "relay session");
  let nativeResult: Promise<{ text: string }> | undefined;
  try {
    let runId: unknown;
    let newRunId: unknown;
    const outboxRow = (id = runId) =>
      createCorePluginStateKeyedStore({
        ownerId: "core:talk-ohr-inbox",
        namespace: "detached-results",
        retention: "retained",
      }).lookup(
        outbox.detachedTalkResultKey({
          deviceId,
          sessionKey: target.canonicalKey,
          runId: String(id),
        }),
      );
    if (native) {
      const runAgentConsult = expectDefined(bridgeRequest?.runAgentConsult, "native consult");
      nativeResult = runAgentConsult({ prompt: "Summarize the report." });
      void nativeResult.catch(() => undefined);
      if (scenario === "native-intent-write-failure") {
        // Without a durable intent a restart could lose the answer, so the run never starts.
        await expect(nativeResult).rejects.toThrow();
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
        expect(session.detachedAnswers?.size ?? 0).toBe(0);
        expect(record).not.toHaveBeenCalled();
        expect(inbox.requests).toEqual([]);
        return;
      }
      await modelStarted.promise;
      runId = runEmbeddedAgent.mock.calls[0]?.[0]?.runId;
    } else {
      if (forced) {
        // A final user transcript without a native consult makes the relay force one.
        bridgeRequest?.onTranscript?.("user", "Summarize the report.", true);
        await vi.waitFor(() =>
          expect(
            broadcast.mock.calls.some(
              ([, payload]) => asOptionalRecord(payload)?.type === "toolCall",
            ),
          ).toBe(true),
        );
        const handle = expectDefined(session.harness.forcedConsults.handles()[0], "forced consult");
        callId = handle.id;
        if (forcedNative) {
          // The provider calls the consult tool itself as well; the call joins the forced one.
          bridgeRequest?.onToolCall?.({
            itemId: "native-consult-item",
            callId: "native-consult",
            name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
            args: { question: "Summarize the report." },
          });
          expect(session.harness.forcedConsults.nativeCallIds(handle)).toEqual(["native-consult"]);
        }
      }
      if (providerCancel) {
        // The provider asks for the consult itself; the client runs it under the provider's ID.
        callId = "provider-consult";
        bridgeRequest?.onToolCall?.({
          itemId: "provider-consult-item",
          callId,
          name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
          args: input.args,
        });
      }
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
    if (finalBeforeClose) {
      releaseModel.resolve();
      await finalCommitted.promise;
      await input.waitForDispatchEnd();
      if (scenario === "native-written") {
        // The provider writes the returned text to its socket; nothing confirms it was heard.
        await expect(expectDefined(nativeResult, "native result")).resolves.toEqual({
          text: answer,
        });
      } else if (unreadable) {
        // The settled run's history is inconclusive, so its intent stays instead of a release.
        await vi.waitFor(() =>
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(`could not read the answer for run ${String(runId)}`),
          ),
        );
        await expect(outboxRow()).resolves.toMatchObject({ state: "intent" });
      } else if (heldRead) {
        // The run settled without a final notification; its history read has not returned yet.
        await readStarted.promise;
        expect(publication).toHaveBeenCalled();
      } else if (unpublished) {
        // The run settled without a final notification; its history still holds the answer.
        await vi.waitFor(() =>
          expect(session.detachedAnswers?.get(String(runId))?.text).toBe(answer),
        );
        expect(publication).toHaveBeenCalled();
      } else if (scenario !== "unsubmitted-final") {
        await rpc("talk.session.submitToolResult", {
          sessionId: relay.relaySessionId,
          callId,
          result: { text: answer },
          ...(scenario === "forced-suppressed" ? { options: { suppressResponse: true } } : {}),
        });
      }
      if (scenario === "queued-final") {
        expect(queuedResults).toEqual([{ text: answer }]);
      }
      if (scenario === "forced-prompted") {
        expect(transport.sendUserMessage).toHaveBeenCalledWith(expect.stringContaining(answer));
      }
      if (forcedNative) {
        // The provider received the result on its own call: speech only when unsuppressed.
        expect(transport.submitToolResult).toHaveBeenCalledWith(
          "native-consult",
          { text: answer },
          undefined,
        );
        expect(transport.sendUserMessage).not.toHaveBeenCalled();
      }
    }
    if (cancelOutput) {
      // A newer consult is still working when the client cancels the provider's output.
      const ack = await rpc("talk.client.toolCall", {
        sessionKey: input.sessionKey,
        relaySessionId: relay.relaySessionId,
        voiceSessionId: relay.relaySessionId,
        callId: "new-ohr-consult",
        name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
        args: input.args,
      });
      await newRoundStarted.promise;
      newRunId = ack.runId;
      expect(newRunId).not.toBe(runId);
      await expect(outboxRow(newRunId)).resolves.toMatchObject({ state: "intent" });
      // Output claims the Talk turn the client cancels.
      bridgeRequest?.onAudio(Buffer.from("spoken"));
    }
    if (scenario === "reset-abort") {
      // The provider reconnects; accepted agent work continues without relay correlation.
      bridgeRequest?.onEvent?.({ direction: "client", type: "session.continuity.reset" });
      expect(session.activeAgentRuns.size).toBe(0);
    }
    if (providerCancel) {
      await expect(outboxRow()).resolves.toMatchObject({ state: "intent" });
      bridgeRequest?.onEvent?.({
        direction: "server",
        type: "tool.call.cancelled",
        itemId: callId,
      });
      expect(runSignal?.aborted).toBe(true);
    }
    if (scenario === "provider-cancel") {
      // The cancellation deleted the run's intent, so no later start delivers its final either.
      await vi.waitFor(() => expect(outboxRow()).resolves.toBeUndefined());
    } else if (scenario === "provider-cancel-release-failure") {
      await deleteStarted.promise;
    }
    if (providerCancel) {
      // Its reply raced the cancellation and commits anyway.
      releaseModel.resolve();
      await finalCommitted.promise;
      await input.waitForDispatchEnd();
      await input.drainPublications();
    }
    if (heldFinalization) {
      releaseModel.resolve();
      await finalCommitted.promise;
      await vi.waitFor(() => expect(publication).toHaveBeenCalled());
    }
    if (scenario === "refused-abort") {
      // Like a run whose finalization froze cancellation, the controller refuses the abort.
      const requestCancellation = rpcSources.requestRpcSourceCancellation;
      refusal = vi
        .spyOn(rpcSources, "requestRpcSourceCancellation")
        .mockImplementation((ref, ...rest) =>
          ref.input.protocolRunId === String(runId) ? false : requestCancellation(ref, ...rest),
        );
    }
    if (scenario === "write-failure-restart") {
      // The run's intent is durable before its answer exists.
      await vi.waitFor(() => expect(outboxRow()).resolves.toMatchObject({ state: "intent" }));
      // Shutdown begins: the outbox stops, and the answer's own write will fail.
      await runningOutbox.stop();
      writesFail = true;
    }
    if (scenario === "unpublished-final-restart") {
      // The Gateway restarts while the relay is open: fresh store handles and a fresh outbox,
      // so only the durable intent and the transcript remain.
      await runningOutbox.stop();
      resetPluginStateStoreForTests({ closeDatabase: false });
      runningOutbox = outbox.startDetachedTalkResultOutbox({
        getConfig: context.getRuntimeConfig,
        warn: () => {},
      });
      await Promise.race([inbox.acknowledged, wait(5_000)]);
      expect(record).not.toHaveBeenCalled();
    }
    const closing: Promise<unknown> =
      scenario === "queued-final"
        ? // The provider gives up its reconnect, closes, and drops the queued result.
          (() => {
            bridgeRequest?.onClose?.("error");
            return expectDefined(session.closing?.completion, "relay close");
          })()
        : cancelOutput
          ? rpc("talk.session.cancelOutput", {
              sessionId: relay.relaySessionId,
              turnId: expectDefined(session.harness.talk.activeTurnId, "Talk turn"),
            })
          : releaseFailure
            ? // talk.session.close awaits this owner and responds with its rejection.
              expect(
                Promise.resolve(closeRelaySession(session, "completed", { disposition: "abort" })),
              ).rejects.toThrow("Realtime relay could not release an Ohr inbox delivery intent")
            : rpc("talk.session.close", {
                sessionId: relay.relaySessionId,
                disposition: abort ? "abort" : "detach",
              });
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    if (scenario === "unsubmitted-final") {
      await recordStarted.promise;
      await wait(100);
      expect(closed).toBe(false);
      releaseRecord.resolve();
      await closing;
      await expect(outboxRow()).resolves.toBeDefined();
    }
    if (scenario === "abort-release-failure") {
      await deleteStarted.promise;
      await wait(100);
      expect(closed).toBe(false);
      releaseDelete.resolve();
    }
    if (scenario === "abort-early-release-failure") {
      // The delete already failed, while the provider is still closing.
      await deleteStarted.promise;
      await wait(100);
      expect(unhandled).toEqual([]);
      expect(closed).toBe(false);
      providerClosed.resolve();
    }
    if (scenario === "provider-cancel-release-failure") {
      // The provider cancellation's intent delete is still running: the close waits for it.
      await wait(100);
      expect(closed).toBe(false);
      releaseDelete.resolve();
    }
    if (heldRead) {
      // The abort cancelled no running consult, so the settled run keeps its intent, and the
      // close waits for its history read.
      await wait(100);
      expect(closed).toBe(false);
      await expect(outboxRow()).resolves.toMatchObject({ state: "intent" });
      releaseRead.resolve();
    }
    if (scenario === "final-during-close") {
      // The final commits after close began, while the provider is still closing.
      await vi.waitFor(() => expect(transport.close).toHaveBeenCalled());
      releaseModel.resolve();
      await finalCommitted.promise;
      await recordStarted.promise;
      providerClosed.resolve();
      await wait(100);
      expect(closed).toBe(false);
      releaseRecord.resolve();
      await closing;
      await expect(outboxRow()).resolves.toBeDefined();
    }
    await closing;
    if (cancelOutput) {
      // The cancellation returns only after the newer round's intent delete committed.
      expect(newRoundSignal?.aborted).toBe(true);
      await expect(outboxRow(newRunId)).resolves.toBeUndefined();
      releaseNewRound.resolve();
      await newRoundCommitted.promise;
      // chat.send's transcript preparation still hands the cancelled round's final to the
      // relay, so Chat keeps only its hidden copy.
      const cancelledRound = loadTranscriptEventsSync(scope()).flatMap((event) => {
        const message = asOptionalRecord(asOptionalRecord(event)?.message);
        return message && JSON.stringify(message.content).includes("CANCELLED ROUND")
          ? [message]
          : [];
      });
      expect(cancelledRound).toEqual([expect.objectContaining({ display: false })]);
      // Only a provider that cannot cancel a single response ends the session.
      expect(relaySessions.has(relay.relaySessionId)).toBe(scenario === "cancel-turn");
    }
    if (scenario === "cancel-turn") {
      await input.waitForDispatchEnd();
      await input.drainPublications();
      await rpc("talk.session.close", { sessionId: relay.relaySessionId, disposition: "detach" });
    }
    if (scenario === "abort") {
      // Close resolves only after the abort's intent delete committed.
      await expect(outboxRow()).resolves.toBeUndefined();
    }
    if (scenario === "reset-abort") {
      // The abort no longer owned the detached run: it keeps running, and so does its intent.
      expect(runSignal?.aborted).toBe(false);
      await expect(outboxRow()).resolves.toMatchObject({ state: "intent" });
    }
    if (heldRead) {
      await expect(outboxRow()).resolves.toMatchObject({
        state: expect.stringMatching(/^(pending|delivered)$/u),
      });
    }
    if (scenario === "accepted-abort-unpublished-final") {
      // The abort cancelled the run after it saved its final, so the close offered that final.
      expect(runSignal?.aborted).toBe(true);
      await expect(outboxRow()).resolves.toMatchObject({
        state: expect.stringMatching(/^(pending|delivered)$/u),
      });
      releaseFinalization.resolve();
    }
    if (refusal) {
      // The abort reached the controller, which refused it: the run keeps going with its intent.
      expect(refusal.mock.calls.some(([ref]) => ref.input.protocolRunId === String(runId))).toBe(
        true,
      );
      refusal.mockRestore();
      expect(runSignal?.aborted).toBe(false);
      await expect(outboxRow()).resolves.toMatchObject({ state: "intent" });
      releaseFinalization.resolve();
    }
    if (scenario === "provider-cancel-release-failure") {
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("could not release the delivery intent of a cancelled consult"),
      );
    }
    if (deleteFailure) {
      expect(unhandled).toEqual([]);
      // Accepted edge case: the intent stays, so a restart could still offer this answer.
      await expect(outboxRow()).resolves.toMatchObject({ state: "intent" });
      deletesFail = false;
      // Later cells start fresh outboxes; this aborted run must not be recovered there.
      await outbox.releaseDetachedTalkResultIntent({
        deviceId,
        sessionKey: target.canonicalKey,
        runId: String(runId),
      });
    }
    if (scenario === "foreign-store") {
      // Same run, conversation key, and transcript window, committed to another store.
      const { agentId, sessionId } = scope();
      emitSessionTranscriptUpdate({
        target: {
          agentId,
          sessionId,
          sessionKey: target.canonicalKey,
          storePath: "/nonexistent/other-store/openclaw-agent.sqlite",
        },
        runId: String(runId),
        message: makeAgentAssistantMessage({ content: [{ type: "text", text: "FOREIGN" }] }),
      });
    }
    if (scenario === "foreign-final") {
      // Same run ID, committed in another conversation of the same agent.
      const { agentId, sessionId, storePath } = scope();
      emitSessionTranscriptUpdate({
        target: {
          agentId,
          sessionId: `${sessionId}-other`,
          sessionKey: `agent:${agentId}:other`,
          storePath,
        },
        runId: String(runId),
        message: makeAgentAssistantMessage({ content: [{ type: "text", text: "FOREIGN" }] }),
      });
    }
    releaseModel.resolve();
    if (nativeResult) {
      await expect(nativeResult).resolves.toMatchObject({ text: answer });
    }
    if (scenario === "write-failure-restart") {
      await writeFailed.promise;
      // The close already finished, so the relay hands the answer to the outbox, which holds it
      // in memory; the stopped outbox sent nothing.
      await vi.waitFor(() => expect(session.detachedAnswers?.size ?? 0).toBe(0));
      expect(relaySessions.has(relay.relaySessionId)).toBe(false);
      await wait(300);
      expect(inbox.requests).toEqual([]);
      await expect(outboxRow()).resolves.toMatchObject({ state: "intent" });
      // Storage recovers, and the Gateway restarts in this process: fresh store handles and a
      // fresh outbox. The shared state database stays open because the rest of this Gateway
      // suite reads through it.
      resetPluginStateStoreForTests({ closeDatabase: false });
      writesFail = false;
      runningOutbox = outbox.startDetachedTalkResultOutbox({
        getConfig: context.getRuntimeConfig,
        warn: () => {},
      });
      // The resumed answer is stored before it is sent, so a later restart still holds it.
      await vi.waitFor(() =>
        expect(outboxRow()).resolves.toMatchObject({
          state: expect.stringMatching(/^(pending|delivered)$/u),
        }),
      );
    }
    if (unreadable) {
      // The relay never learned the answer, so the close offered nothing.
      await wait(300);
      expect(inbox.requests).toEqual([]);
      await expect(outboxRow()).resolves.toMatchObject({ state: "intent" });
      // Restart with the window readable again: recovery finds the committed final.
      await runningOutbox.stop();
      resetPluginStateStoreForTests({ closeDatabase: false });
      transcriptUnreadable = false;
      runningOutbox = outbox.startDetachedTalkResultOutbox({
        getConfig: context.getRuntimeConfig,
        warn: () => {},
      });
    }
    await input.waitForDispatchEnd();
    await input.drainPublications();
    if (scenario === "unpersisted-final") {
      // Tracking ends with the run instead of the agent timeout, once its staged answer was
      // pinned and handed to the outbox.
      await vi.waitFor(() => expect(session.detachedAnswers?.size ?? 0).toBe(0), {
        timeout: 10_000,
      });
    }
    const sent = TALK_RELAY_INBOX_SCENARIOS[scenario];
    if (sent === 0) {
      // Offers start as soon as a final commits; allow any stray request to arrive.
      await wait(300);
      expect(inbox.requests).toEqual([]);
      expect(record).not.toHaveBeenCalled();
      return;
    }
    await Promise.race([inbox.acknowledged, wait(5_000)]);
    if (cancelOutput) {
      // A restart finds the older answer delivered and no intent of the cancelled round.
      await runningOutbox.stop();
      resetPluginStateStoreForTests({ closeDatabase: false });
      runningOutbox = outbox.startDetachedTalkResultOutbox({
        getConfig: context.getRuntimeConfig,
        warn: () => {},
      });
    }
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
        text: expectedText,
      }),
    ]);
    // Acknowledged entries leave the outbox: no further offers after a retry window.
    await wait(300);
    expect(inbox.requests).toHaveLength(sent);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/ohr-inbox-secret|127\.0\.0\.1/u);
  } finally {
    releaseModel.resolve();
    releaseNewRound.resolve();
    releaseRecord.resolve();
    providerClosed.resolve();
    releaseDelete.resolve();
    releaseRead.resolve();
    releaseFinalization.resolve();
    refusal?.mockRestore();
    writesFail = false;
    deletesFail = false;
    transcriptUnreadable = false;
    await nativeResult?.catch(() => undefined);
    const active = relaySessions.get(relay.relaySessionId);
    if (active) {
      await closeRelaySession(active, "completed");
    }
    await runningOutbox.stop();
    stateStore?.mockRestore();
    transcriptRead?.mockRestore();
    heldRead?.mockRestore();
    intentWrite?.mockRestore();
    publication?.mockRestore();
    record.mockRestore();
    broadcast.mockRestore();
    warn.mockRestore();
    context.getRuntimeConfig = getConfig;
    process.off("unhandledRejection", onUnhandled);
    await inbox.close();
  }
}
