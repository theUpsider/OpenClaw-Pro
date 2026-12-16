import { publishTranscriptUpdate } from "../../../config/sessions/session-accessor.sqlite-events.js";
import { resolveSqliteScope } from "../../../config/sessions/session-accessor.sqlite-read-scope.js";
import { appendExpectedSessionTranscriptTurn } from "../../../config/sessions/session-accessor.sqlite-transcript-turn.js";
import { withSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { composeSessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import { sameSessionTranscriptStorePath } from "../../../config/sessions/transcript-store-identity.js";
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
import {
  enqueueDetachedTalkResult,
  readDetachedTalkResultFinal,
  recordDetachedTalkResultIntent,
  releaseDetachedTalkResultIntent,
} from "../detached-result-outbox.js";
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
// row supplies the text, so an answer whose persistence failed is never offered.
//
// Delivery rule: an answer is never lost. No provider confirms that the user heard a whole
// answer: an accepted tool result, a socket write, or a result queued across a reconnect only
// reached the provider. So live speech never releases an answer; every close offers each answer
// committed before it, and hearing it twice (live and from the inbox) is tolerated. Each run's
// intent ends one of two ways. A cancellation (an abort close, `talk.session.cancelOutput`, or
// the provider cancelling the consult's tool call) releases the intents of exactly the runs it
// aborts that committed no final before it, so a final they commit afterwards is never offered;
// the RPC cancellations return once those deletes settle. It never touches a run it did not
// abort: one a continuity reset detached, one that already settled, or one whose controller
// refused the abort because its finalization already froze cancellation. Every other run offers
// its final when it commits, also after the close, and releases its intent only when its fully
// readable conversation history holds no final. The inbox stores
// at most one entry per run, because the outbox key is derived from the run. Accepted edge case:
// a final whose publication failed counts as unfinished when a cancellation aborts its run
// before that run settled. A run is admitted only after its durable intent is recorded, so a
// restart recovers any committed answer from the conversation's transcript windows; the relay
// hands each offer to the outbox and keeps no retries.

async function trackRelayDetachedAnswer(
  session: RelaySession,
  runId: string,
  source: RpcSourceRef | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<void> {
  // A context without runtime config has no inbox bound, so its runs are not tracked.
  const url = session.context.getRuntimeConfig?.()?.talk?.ohrInbox?.url?.trim();
  const { deviceId } = session;
  const { agentId, canonicalKey, storePath } = session.sessionTarget;
  if (
    !deviceId ||
    !url ||
    // Without its controller source the run's end is unobservable, so nothing bounds tracking.
    !source ||
    session.detachedAnswers?.has(runId) ||
    // Incognito conversations keep no durable state, so their answers never enter the outbox.
    isIncognitoSessionKey(canonicalKey)
  ) {
    return;
  }
  // The database this conversation's transcript commits publish, resolved like the publisher.
  const transcriptStorePath = resolveSqliteScope({
    agentId,
    sessionKey: canonicalKey,
    storePath,
    env,
  }).path;
  const intent = { url, deviceId, agentId, sessionKey: canonicalKey, storePath, runId };
  const answer: RelayDetachedAnswer = {
    runId,
    url,
    deviceId,
    stop: () => {},
    release: () => releaseDetachedTalkResultIntent(intent),
  };
  answer.stop = onInternalSessionTranscriptUpdate((update) => {
    const target = update.target;
    // Run IDs are not unique across conversations or stores. The row must belong to this
    // conversation in this store and to the transcript window the run's own source writes,
    // which also follows a committed successor window.
    if (
      update.runId !== runId ||
      target?.agentId !== agentId ||
      target.sessionKey !== canonicalKey ||
      !sameSessionTranscriptStorePath(target.storePath, transcriptStorePath) ||
      target.sessionId !== getRpcSourceIdentity(source).sessionId
    ) {
      return;
    }
    const text = isTalkAgentConsultFinalMessage(update.message)
      ? extractAssistantPhaseText(update.message)
      : undefined;
    if (text) {
      answer.text = text;
      void offerRelayDetachedAnswer(session, answer);
    }
  });
  (session.detachedAnswers ??= new Map()).set(runId, answer);
  try {
    await recordDetachedTalkResultIntent(intent);
  } catch (error) {
    // Without a durable intent a restart could lose the answer, so the run is not admitted.
    answer.stop();
    if (session.detachedAnswers?.get(runId) === answer) {
      session.detachedAnswers.delete(runId);
    }
    throw new Error("Realtime relay could not record the Ohr inbox delivery intent", {
      cause: error,
    });
  }
  // A run commits its final before its source settles, but the final's publication can fail
  // after its durable append. So a run that settled without a final notification is checked
  // against its conversation's history: a committed final is still owed, and only a run whose
  // readable history holds none (failed, aborted, or timed out) releases its intent.
  const settled = () => {
    answer.stop();
    if (answer.text !== undefined || session.detachedAnswers?.get(runId) !== answer) {
      return;
    }
    void readDetachedTalkResultFinal(intent).then(
      (text) => {
        if (session.detachedAnswers?.get(runId) !== answer) {
          return;
        }
        if (!text) {
          session.detachedAnswers.delete(runId);
          // A kept intent without a final is never offered; the next start checks it again.
          void answer
            .release()
            .catch(() =>
              session.context.logGateway.warn(
                `talk ohr inbox: could not release the delivery intent for run ${runId}; the next start checks it again`,
              ),
            );
          return;
        }
        answer.text = text;
        void offerRelayDetachedAnswer(session, answer);
      },
      // Unlisted or unreadable history is inconclusive: the intent stays, and the next start
      // reads the conversation again.
      () =>
        session.context.logGateway.warn(
          `talk ohr inbox: could not read the answer for run ${runId}; the next start retries`,
        ),
    );
  };
  void source.input.settlement.promise.then(settled, settled);
}

function offerRelayDetachedAnswer(
  session: RelaySession,
  answer: RelayDetachedAnswer,
): Promise<void> {
  // A cancellation removes the runs it aborted before anything can offer them.
  if (
    answer.text === undefined ||
    answer.recording ||
    !session.closing ||
    session.detachedAnswers?.get(answer.runId) !== answer
  ) {
    return answer.recording ?? Promise.resolve();
  }
  answer.stop();
  const { context } = session;
  // A failed answer write keeps custody in the run's durable intent, so nothing here retries.
  const handedOff = () => {
    if (session.detachedAnswers?.get(answer.runId) === answer) {
      session.detachedAnswers.delete(answer.runId);
    }
  };
  const recording = enqueueDetachedTalkResult(
    {
      url: answer.url,
      deviceId: answer.deviceId,
      sessionKey: session.sessionTarget.canonicalKey,
      runId: answer.runId,
      text: answer.text,
    },
    { getConfig: context.getRuntimeConfig, warn: (message) => context.logGateway.warn(message) },
  ).then(handedOff, handedOff);
  answer.recording = recording;
  return recording;
}

/**
 * Runs when close begins and offers every committed answer. A run no abort cancelled offers its
 * final when it commits, or when its settled history read finds it.
 */
export function offerRelayDetachedAnswers(session: RelaySession): void {
  for (const answer of session.detachedAnswers?.values() ?? []) {
    void offerRelayDetachedAnswer(session, answer);
  }
}

/**
 * Releases the intents of the runs a cancellation just aborted (their controller accepted the
 * abort) that committed no final before it, so nothing they commit afterwards is offered. Every
 * other answer keeps its intent. Settles once every delete settled and rejects when one failed.
 */
export async function releaseCancelledRelayDetachedAnswers(
  session: RelaySession,
  runIds: readonly string[],
): Promise<void> {
  const releases: Promise<void>[] = [];
  for (const runId of runIds) {
    const answer = session.detachedAnswers?.get(runId);
    if (!answer || answer.text !== undefined) {
      continue;
    }
    answer.stop();
    session.detachedAnswers?.delete(runId);
    releases.push(answer.release());
  }
  const errors = (await Promise.allSettled(releases)).flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (errors.length > 0) {
    // Those intents stay, so a restart could still deliver an aborted run's answer.
    throw new Error("Realtime relay could not release an Ohr inbox delivery intent", {
      cause: errors.length === 1 ? errors[0] : new AggregateError(errors),
    });
  }
}

/**
 * Calls `done` in the same turn that finds no detached answer write in flight, including
 * writes for finals that commit while close is still running, so none can start in between.
 */
export function whenRelayDetachedAnswersRecorded(session: RelaySession, done: () => void): void {
  const writes = [...(session.detachedAnswers?.values() ?? [])].flatMap((answer) =>
    answer.recording ? [answer.recording] : [],
  );
  if (writes.length === 0) {
    done();
    return;
  }
  void Promise.all(writes).then(() => whenRelayDetachedAnswersRecorded(session, done));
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
          await trackRelayDetachedAnswer(session, params.runId, chat, physicalSource.options.env);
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
