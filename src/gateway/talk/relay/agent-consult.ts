import { publishTranscriptUpdate } from "../../../config/sessions/session-accessor.sqlite-events.js";
import { appendExpectedSessionTranscriptTurn } from "../../../config/sessions/session-accessor.sqlite-transcript-turn.js";
import { withSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { composeSessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import { isIncognitoSessionKey } from "../../../routing/session-key.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  type RpcSourceRef,
} from "../../../sessions/session-controller.rpc-sources.js";
import { onInternalSessionTranscriptUpdate } from "../../../sessions/transcript-events.js";
import { extractAssistantPhaseText } from "../../../shared/chat-message-content.js";
import { withClientVoiceSessionSettlement } from "../../../talk/client-voice-session-lifecycle.js";
import type { ClientVoiceSessionSource } from "../../../talk/client-voice-session-source.js";
import { registerClientVoiceConsultRun } from "../../../talk/client-voice-session.js";
import type { RealtimeVoiceAgentConsultRunner } from "../../../talk/provider-types.js";
import { abortChatRunById } from "../../chat-abort.js";
import {
  isTalkAgentConsultFinalMessage,
  prepareTalkAgentConsultTranscript,
} from "../agent-consult-transcript.js";
import type { TalkAgentConsultRequest } from "../client-agent-consult.types.js";
import { enqueueDetachedTalkResult } from "../detached-result-outbox.js";
import { isTalkConsultSourceCurrent } from "../run-ownership.js";
import {
  hasRelayAgentRunRegistrations,
  type RelayAgentRun,
  type RelayAgentRunRegistration,
  type RelayDetachedAnswer,
  type RelaySession,
} from "./state.js";
import { captureRelayVoiceSessionSource, ensureRelayVoiceSession } from "./voice.js";

// One late-answer publisher serves every consult path (client tool calls through Chat, forced
// consults, and native provider delegations). This conversation's committed final transcript
// row supplies the text, so an answer whose persistence failed is never offered. A confirmed
// speech handover marks it spoken, and a detaching close offers every committed answer that
// was never handed to speech. An answer leaves relay custody only after the outbox committed
// it durably.

function trackRelayDetachedAnswer(
  session: RelaySession,
  runId: string,
  source: RpcSourceRef | undefined,
): void {
  const url = session.context.getRuntimeConfig().talk?.ohrInbox?.url?.trim();
  const { agentId, canonicalKey } = session.sessionTarget;
  if (
    !session.deviceId ||
    !url ||
    // Without its controller source the run's end is unobservable, so nothing bounds tracking.
    !source ||
    session.detachedAnswers?.has(runId) ||
    // Incognito conversations keep no durable state, so their answers never enter the outbox.
    isIncognitoSessionKey(canonicalKey)
  ) {
    return;
  }
  const answer: RelayDetachedAnswer = { runId, url, deviceId: session.deviceId, stop: () => {} };
  answer.stop = onInternalSessionTranscriptUpdate((update) => {
    const target = update.target;
    // Run IDs are not unique across conversations or stores. The row must belong to this
    // conversation and to the transcript window the run's own source writes, which also
    // follows a committed successor window.
    if (
      update.runId !== runId ||
      target?.agentId !== agentId ||
      target.sessionKey !== canonicalKey ||
      target.sessionId !== getRpcSourceIdentity(source).sessionId ||
      !isTalkAgentConsultFinalMessage(update.message)
    ) {
      return;
    }
    const text = extractAssistantPhaseText(update.message);
    if (text) {
      answer.text = text;
      void offerRelayDetachedAnswer(session, answer);
    }
  });
  (session.detachedAnswers ??= new Map()).set(runId, answer);
  // A run commits its final before its source settles; one that settled without a final
  // (failed, aborted, or timed out) has nothing left to offer.
  const settled = () => {
    answer.stop();
    if (answer.text === undefined && session.detachedAnswers?.get(runId) === answer) {
      session.detachedAnswers.delete(runId);
    }
  };
  void source.input.settlement.promise.then(settled, settled);
}

function offerRelayDetachedAnswer(
  session: RelaySession,
  answer: RelayDetachedAnswer,
): Promise<void> {
  if (
    answer.text === undefined ||
    answer.recording ||
    session.closing?.disposition !== "detach" ||
    session.detachedAnswers?.get(answer.runId) !== answer
  ) {
    return answer.recording ?? Promise.resolve();
  }
  answer.stop();
  const { context } = session;
  answer.recording = enqueueDetachedTalkResult(
    {
      url: answer.url,
      deviceId: answer.deviceId,
      sessionKey: session.sessionTarget.canonicalKey,
      runId: answer.runId,
      text: answer.text,
    },
    { getConfig: context.getRuntimeConfig, warn: (message) => context.logGateway.warn(message) },
  ).then(() => {
    // A failed write already warned; the answer stays in the conversation either way.
    if (session.detachedAnswers?.get(answer.runId) === answer) {
      session.detachedAnswers.delete(answer.runId);
    }
  });
  return answer.recording;
}

/**
 * Runs when close begins. Detach offers unspoken answers now and later finals as they commit;
 * the returned promise settles once the answers offered now are durably recorded.
 */
export function settleRelayDetachedAnswers(session: RelaySession): Promise<unknown> | undefined {
  const answers = session.detachedAnswers;
  if (!answers) {
    return undefined;
  }
  if (session.closing?.disposition === "detach") {
    return Promise.all(
      [...answers.values()].map((answer) => offerRelayDetachedAnswer(session, answer)),
    );
  }
  for (const answer of answers.values()) {
    answer.stop();
  }
  answers.clear();
  return undefined;
}

type RelayAgentConsultRunner = RealtimeVoiceAgentConsultRunner & {
  adoptCompletionClaims: () => void;
  claimAppend: () => boolean;
  claimFailureAppend: () => boolean;
  revokeRequesterFinal?: () => void;
  steer?: RealtimeVoiceAgentConsultRunner;
};

export function bindTalkRealtimeRelayAgentConsult(
  runPrompt: RelayAgentConsultRunner,
  isCurrent: () => boolean,
  waitForTranscript: (signal?: AbortSignal) => Promise<void>,
) {
  const bindReadiness =
    (runner: RealtimeVoiceAgentConsultRunner, closedMessage: string) =>
    async (request: TalkAgentConsultRequest) => {
      if (!isCurrent()) {
        throw new Error(closedMessage);
      }
      await waitForTranscript(request.signal);
      if (!isCurrent()) {
        throw new Error(closedMessage);
      }
      return await runner(request);
    };
  const steer = runPrompt.steer;
  const claimForCurrentOwner = (claim: "claimAppend" | "claimFailureAppend") => {
    const current = isCurrent();
    const claimed = runPrompt[claim]();
    return current && claimed;
  };
  const lifecycleMethods = {
    adoptCompletionClaims: () => runPrompt.adoptCompletionClaims(),
    claimAppend: () => claimForCurrentOwner("claimAppend"),
    claimFailureAppend: () => claimForCurrentOwner("claimFailureAppend"),
    revokeRequesterFinal: () => runPrompt.revokeRequesterFinal?.(),
    ...(steer
      ? {
          steer: bindReadiness(steer, "Realtime relay session is no longer active"),
        }
      : {}),
  };
  return Object.assign(
    bindReadiness(runPrompt, "Realtime gateway-relay session is closed"),
    lifecycleMethods,
  );
}

export function createRelayAgentRunRegistration(
  getRelaySession: (relaySessionId: string, connId: string) => RelaySession,
) {
  return async function registerTalkRealtimeRelayAgentRun(params: {
    relaySessionId: string;
    connId: string;
    sessionKey: string;
    runId: string;
    callId?: string;
    transcriptSessionId?: string;
    assertCurrent?: () => void;
    registerVoice?: (
      assertCurrent: () => void,
      physicalSource: ClientVoiceSessionSource,
      onRegistered: (release: () => void) => void,
    ) => Promise<void>;
  }): Promise<RelayAgentRunRegistration> {
    const session = getRelaySession(params.relaySessionId, params.connId);
    const callId = params.callId?.trim();
    const previous = session.activeAgentRuns.get(params.runId);
    const run: RelayAgentRun =
      previous?.sessionKey === params.sessionKey
        ? previous
        : { runId: params.runId, sessionKey: params.sessionKey };
    const controllerTarget = captureSessionTarget({
      storeScope: session.sessionTarget.storePath,
      sessionKey: session.sessionTarget.canonicalKey,
      agentId: session.sessionTarget.agentId,
    });
    const chat = getRpcSourceForGateway(
      params.runId,
      session.context.resolveGatewayContext,
      controllerTarget,
    );
    let chatSessionId = chat && getRpcSourceIdentity(chat).sessionId;
    const chatGeneration = chat && getRpcSourceLifecycleGeneration(chat);
    let installed = false;
    let transcriptSession: { sessionId: string; lifecycleRevision?: string } | undefined;
    const ownsSlot = () =>
      callId
        ? session.activeAgentToolCalls.get(callId) === registration
        : run.standalone === registration;
    const ownsChat = (phase: "active" | "completion" = "active") =>
      chat && chatSessionId
        ? isTalkConsultSourceCurrent({
            entry: chat,
            connectionId: params.connId,
            sessionId: chatSessionId,
            sessionKey: params.sessionKey,
            lifecycleGeneration: chatGeneration,
            phase,
          })
        : getRpcSourceForGateway(
            params.runId,
            session.context.resolveGatewayContext,
            controllerTarget,
          ) === undefined;
    const isCurrent = (phase: "active" | "completion" = "active") =>
      ownsChat(phase) && session.activeAgentRuns.get(params.runId) === run && ownsSlot();
    const canReleaseVoice = () =>
      isCurrent() && !hasRelayAgentRunRegistrations(session, run, registration);
    const release = () => {
      if (!ownsSlot()) {
        return;
      }
      if (callId) {
        session.activeAgentToolCalls.delete(callId);
      } else {
        delete run.standalone;
      }
      if (
        session.activeAgentRuns.get(params.runId) === run &&
        !hasRelayAgentRunRegistrations(session, run)
      ) {
        session.activeAgentRuns.delete(params.runId);
        run.releaseVoice?.();
      }
    };
    const registration: RelayAgentRunRegistration = {
      run,
      onSessionIdChanged(sessionId) {
        // Only the exact retained source may carry a committed successor.
        if (
          !chat ||
          !ownsSlot() ||
          session.activeAgentRuns.get(params.runId) !== run ||
          getRpcSourceForGateway(
            params.runId,
            session.context.resolveGatewayContext,
            controllerTarget,
          ) !== chat ||
          !isTalkConsultSourceCurrent({
            entry: chat,
            connectionId: params.connId,
            sessionId,
            sessionKey: params.sessionKey,
            lifecycleGeneration: chatGeneration,
            phase: "active",
          })
        ) {
          throw new Error("Realtime relay successor registration is no longer current");
        }
        chatSessionId = sessionId;
      },
      prepareTranscript(message, sourceText) {
        if (run.detached) {
          return message;
        }
        if (transcriptSession && isTalkAgentConsultFinalMessage(message)) {
          const answer = structuredClone(message);
          session.unspokenAnswers ??= new Map();
          const admitted = transcriptSession;
          session.unspokenAnswers.set(params.runId, async (writer) => {
            const { agentId, canonicalKey: sessionKey, storePath } = session.sessionTarget;
            const assertCurrent = composeSessionSourceAssertion(
              [writer.assertCurrent],
              (assertSource) => {
                assertSource();
                session.runAuthority?.assertCurrent();
                session.sessionTarget.assertCurrent(session.context.getRuntimeConfig());
              },
            );
            const target = {
              agentId,
              sessionKey,
              storePath,
              sessionId: admitted.sessionId,
              env: writer.options.env,
            };
            const eventId = `talk-detached:${session.id}:${params.runId}`;
            const result = await appendExpectedSessionTranscriptTurn(target, {
              keyFormat: "agent-qualified",
              expectedSessionId: admitted.sessionId,
              selectedSessionId: admitted.sessionId,
              selectedLifecycleRevision: admitted.lifecycleRevision,
              sessionFile: sessionKey,
              assertCurrent,
              messages: [
                {
                  eventId,
                  message: {
                    ...answer,
                    usage: undefined,
                    idempotencyKey: eventId,
                    excludeFromContext: true,
                  },
                },
              ],
            });
            if (result.rejectedReason) {
              throw new Error("Realtime relay answer session changed before append");
            }
            for (const appended of result.appendedMessages) {
              await publishTranscriptUpdate(target, {
                message: appended.message,
                messageId: appended.messageId,
              });
            }
          });
        }
        return prepareTalkAgentConsultTranscript(message, sourceText);
      },
      isCurrent,
      release,
      handOver: () => {
        const answer = session.detachedAnswers?.get(params.runId);
        // A handover before the answer committed, or after close began, cannot speak it.
        if (answer?.text !== undefined && !session.closing) {
          session.detachedAnswers?.delete(params.runId);
          answer.stop();
        }
      },
      abortIfCurrent: () => {
        const uninstalled =
          !installed &&
          !session.activeAgentRuns.has(params.runId) &&
          (!callId || !session.activeAgentToolCalls.has(callId));
        if (
          (canReleaseVoice() || uninstalled) &&
          chat &&
          getRpcSourceForGateway(
            params.runId,
            session.context.resolveGatewayContext,
            controllerTarget,
          ) === chat
        ) {
          abortChatRunById(session.context, {
            runId: params.runId,
            expectedEntry: chat,
            stopReason: "voice session binding failed",
            diagnosticReason: "talk",
          });
        }
      },
    };
    const assertCallerCurrent = () => {
      params.assertCurrent?.();
      if (!ownsChat()) {
        throw new Error("Realtime relay run registration changed while waiting");
      }
      if (getRelaySession(params.relaySessionId, params.connId) !== session) {
        throw new Error("Realtime relay session changed during run registration");
      }
      if (
        callId &&
        (session.toolCalls.isAgentCompleted(callId) || session.toolCalls.hasCancelled(callId))
      ) {
        throw new Error("Realtime provider cancelled the tool call before run registration");
      }
    };
    const assertCurrent = () => {
      assertCallerCurrent();
      if (!isCurrent()) {
        throw new Error("Realtime relay run registration changed while waiting");
      }
    };
    try {
      const source = captureRelayVoiceSessionSource(session);
      return await withClientVoiceSessionSettlement(
        async () => {
          assertCallerCurrent();
          if (callId && !session.toolCalls.tryAdmit([callId])) {
            throw new Error("Realtime relay tool-call session limit exceeded");
          }
          session.activeAgentRuns.set(params.runId, run);
          if (callId) {
            session.activeAgentToolCalls.set(callId, registration);
          } else {
            run.standalone = registration;
          }
          installed = true;
          if (!(await ensureRelayVoiceSession(session))) {
            throw new Error("Realtime relay voice session could not be created for agent consult");
          }
          assertCurrent();
          const { agentId, sessionKey } = session.sessionTarget;
          const physicalSource = captureRelayVoiceSessionSource(session);
          physicalSource.assertCurrent();
          if (params.transcriptSessionId) {
            const sessionId = params.transcriptSessionId;
            transcriptSession = await withSessionEntryReadOnlyInWorker(
              {
                agentId,
                sessionKey: params.sessionKey,
                storePath: session.sessionTarget.storePath,
                env: physicalSource.options.env,
              },
              assertCurrent,
              async (read) => {
                if (!read.ok) {
                  throw read.error;
                }
                if (read.value?.sessionId !== sessionId) {
                  throw new Error("Realtime relay transcript changed before agent dispatch");
                }
                return { sessionId, lifecycleRevision: read.value.lifecycleRevision };
              },
            );
          }
          const onRegistered = (releaseVoice: () => void) => {
            run.releaseVoice = releaseVoice;
          };
          if (params.registerVoice) {
            await params.registerVoice(assertCurrent, physicalSource, onRegistered);
          } else {
            await registerClientVoiceConsultRun({
              agentId,
              sessionKey,
              voiceSessionId: session.id,
              runId: params.runId,
              assertCurrent,
              physicalSource,
              onRegistered,
            });
          }
          assertCurrent();
          trackRelayDetachedAnswer(session, params.runId, chat);
          return registration;
        },
        undefined,
        source.settlementContext,
      );
    } catch (error) {
      registration.abortIfCurrent();
      release();
      throw error;
    }
  };
}
