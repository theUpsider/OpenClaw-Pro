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
import { extractAssistantPhaseText } from "../../../shared/chat-message-content.js";
import { withClientVoiceSessionSettlement } from "../../../talk/client-voice-session-lifecycle.js";
import type {
  ClientVoiceSessionSource,
  ClientVoiceSessionWriter,
} from "../../../talk/client-voice-session-source.js";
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
  holdDetachedTalkResultHandoff,
  joinDetachedTalkResultFinals,
  pinDetachedTalkResultIntent,
  readDetachedTalkResultFinals,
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
// consults, and native provider delegations). This conversation's committed transcript supplies
// the text, followed by every final the live consult staged for a detaching close to append, so
// an answer whose own append failed is still offered, and one whose live publication failed
// after its durable append is still found.
//
// Delivery rule: an answer is never lost. No provider confirms that the user heard a whole
// answer: an accepted tool result, a socket write, or a result queued across a reconnect only
// reached the provider. So live speech never releases an answer; every close offers each answer
// committed before it, and hearing it twice (live and from the inbox) is tolerated. Each run's
// history is read once: when its source settles, or when a cancellation (an abort close,
// `talk.session.cancelOutput`, `talk.session.steer` cancel, the provider cancelling the
// consult's tool call, or any other accepted abort such as an ordinary `chat.abort`) aborts it;
// a cancellation's read counts only finals committed up to the abort. A steered run can commit several finals, so the read joins every final of the run into
// its one inbox entry. Each staged final is pinned to the run's intent as it is staged, so a
// restart before that read merges it with the history, also when its own append failed. A history
// holding a final, or a staged final, keeps the run's intent and
// offers that entry at close; the read first pins that entry to the intent, so a restart before
// the close recovers the staged finals too, and neither the close nor that restart offers a
// final an aborted run commits later. A cancellation waits for its abort time to be pinned so
// recovery can exclude later finals even if the answer pin fails. A final the run prepares
// after its abort is neither staged nor shown in Chat. Only a fully readable history without a
// final, and none staged, releases the intent, so a final committed after a cancellation is
// never offered; an unreadable one keeps the intent for the next start. A cancellation never
// touches a run it did not abort:
// one a continuity reset detached, one that already settled, or one whose controller refused
// the abort because its finalization already froze cancellation. A run stays tracked until its
// read and the resulting release or hand-off settled, and close waits for both. The inbox stores
// at most one entry per run, because the outbox key is derived from the run. A run is admitted
// only after its durable intent is recorded, so a restart recovers any committed answer from the
// conversation's transcript windows; the relay hands each offer to the outbox and keeps no
// retries.

// Sessions with a tracked run, also after their close finished: a detached run keeps going, and
// a session-wide steer that aborts it still decides its intent.
const trackingRelaySessions = new Set<RelaySession>();

function forgetRelayDetachedAnswer(session: RelaySession, answer: RelayDetachedAnswer): void {
  if (session.detachedAnswers?.get(answer.runId) === answer) {
    session.detachedAnswers.delete(answer.runId);
  }
  if (!session.detachedAnswers?.size) {
    trackingRelaySessions.delete(session);
  }
}

async function trackRelayDetachedAnswer(
  session: RelaySession,
  runId: string,
  source: RpcSourceRef | undefined,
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
  const intent = { url, deviceId, agentId, sessionKey: canonicalKey, storePath, runId };
  const answer: RelayDetachedAnswer = {
    runId,
    url,
    deviceId,
    read: (abortedAtMs) => readDetachedTalkResultFinals(intent, abortedAtMs),
    release: () => releaseDetachedTalkResultIntent(intent),
    pin: (pinned) => pinDetachedTalkResultIntent({ ...intent, ...pinned }),
  };
  (session.detachedAnswers ??= new Map()).set(runId, answer);
  trackingRelaySessions.add(session);
  try {
    await recordDetachedTalkResultIntent(intent);
  } catch (error) {
    // Without a durable intent a restart could lose the answer, so the run is not admitted.
    forgetRelayDetachedAnswer(session, answer);
    throw new Error("Realtime relay could not record the Ohr inbox delivery intent", {
      cause: error,
    });
  }
  const warn = () =>
    session.context.logGateway.warn(
      `talk ohr inbox: could not update the delivery intent for run ${runId}; the next start checks it again`,
    );
  // A run commits every final before its source settles, so its settled history holds them all.
  const settled = () => void readRelayDetachedAnswer(session, answer).catch(warn);
  void source.input.settlement.promise.then(settled, settled);
  // Every accepted abort, also an ordinary chat.abort outside Talk, reads in its own turn, before
  // the settlement's read, so a final the run commits afterwards is never offered.
  source.input.abortSignal.addEventListener(
    "abort",
    () => void readRelayDetachedAnswer(session, answer, Date.now()).catch(warn),
    { once: true },
  );
}

function stagedRelayAnswers(session: RelaySession, runId: string): string[] {
  return (session.unspokenAnswers?.get(runId) ?? []).flatMap(({ text }) => (text ? [text] : []));
}

/**
 * Reads the run's committed finals once, merged with those staged for a detaching close. A
 * cancellation starts pinning its abort time and staged answers alongside the read. Found
 * answers are pinned to the intent and offered as one entry at close or while closing. The read
 * rejects when the pin fails. A readable history without one releases the
 * intent and rejects when that delete fails; an unreadable one keeps the intent for the next
 * start, pinned to the staged answers and abort time, and rejects when that pin fails, offering
 * the staged answers at close instead.
 */
function readRelayDetachedAnswer(
  session: RelaySession,
  answer: RelayDetachedAnswer,
  abortedAtMs?: number,
) {
  if (answer.reading) {
    return answer.reading;
  }
  const { runId } = answer;
  const forget = () => forgetRelayDetachedAnswer(session, answer);
  // The finals a detaching close appends merge with the committed ones, also when the run's own
  // appends of them failed. Taken now, so a cancellation never includes a final staged after it.
  const staged = stagedRelayAnswers(session, runId);
  // A cancellation pins its abort time and the staged answers at once, ahead of the read's own
  // pin or delete: a restart during the read, or after that pin or delete failed, then offers
  // only the answers committed before the abort and those staged, never a later final.
  const cutoff = abortedAtMs === undefined ? undefined : answer.pin({ staged, abortedAtMs });
  const cutoffSettled = cutoff?.catch(() => {});
  const read = answer.read(abortedAtMs).then(
    async (finals) => {
      // Even an immediate pin or delete failure must leave recovery a settled cutoff.
      // If the cutoff itself failed, still try to save the answer or release the intent.
      if (cutoffSettled) {
        await cutoffSettled;
      }
      const text = joinDetachedTalkResultFinals(finals, staged);
      if (text) {
        try {
          // A restart before the close recovers exactly these answers: the staged ones no
          // transcript may hold, and never a final an aborted run commits after this read.
          await answer.pin({ text });
        } finally {
          // Set only now, so a close waits for the pin through the read. Offered even when the
          // pin failed, so the answer is never lost.
          answer.text = text;
          await offerRelayDetachedAnswer(session, answer);
        }
        return;
      }
      try {
        await answer.release();
      } finally {
        forget();
      }
    },
    async () => {
      let pinned = false;
      try {
        // The next start joins the staged answers to the history it reads up to the abort, so
        // neither an answer whose append failed nor a final committed after the abort is lost
        // or offered.
        await (cutoff ?? (staged.length > 0 ? answer.pin({ staged }) : undefined));
        pinned = true;
      } finally {
        session.context.logGateway.warn(
          `talk ohr inbox: could not read the answer for run ${runId}; the next start retries`,
        );
        // An unpinned intent cannot recover the staged answers after a restart, so the close
        // offers them; the run's entry then holds only those.
        const text = pinned ? undefined : joinDetachedTalkResultFinals(staged);
        if (text) {
          answer.text = text;
          await offerRelayDetachedAnswer(session, answer);
        } else {
          forget();
        }
      }
    },
  );
  // A later caller, such as an abort close after the abort's own read began, sees its failure.
  answer.reading = read;
  // The connection can disappear before this read finishes pinning and offering the answer.
  holdDetachedTalkResultHandoff(read);
  return read;
}

function offerRelayDetachedAnswer(
  session: RelaySession,
  answer: RelayDetachedAnswer,
): Promise<void> {
  // Only the run's history read supplies its text, and the run is offered once, while closing.
  if (
    answer.text === undefined ||
    answer.recording ||
    !session.closing ||
    session.detachedAnswers?.get(answer.runId) !== answer
  ) {
    return answer.recording ?? Promise.resolve();
  }
  const { context } = session;
  // The outbox owns a failed answer write: it retries the write until storage holds the answer
  // or the inbox acknowledged it, so nothing here retries.
  const forget = () => forgetRelayDetachedAnswer(session, answer);
  const handedOff = (outcome: "recorded" | "duplicate" | "unrecorded") => {
    if (answer.recording === recording) {
      answer.recording = undefined;
    }
    // An unrecorded offer over a failed staged pin has no durable custody yet: keep the answer
    // tracked until this close settled, so it still reports the retained pin failure instead of
    // passing over it, also after a detaching close that already finished.
    if (outcome === "unrecorded" && answer.staging) {
      void session.closing?.completion?.then(forget, forget);
      return;
    }
    forget();
  };
  const recording: Promise<void> = enqueueDetachedTalkResult(
    {
      url: answer.url,
      deviceId: answer.deviceId,
      sessionKey: session.sessionTarget.canonicalKey,
      runId: answer.runId,
      text: answer.text,
    },
    { getConfig: context.getRuntimeConfig, warn: (message) => context.logGateway.warn(message) },
  ).then(handedOff, () => {
    if (answer.recording === recording) {
      answer.recording = undefined;
    }
    forget();
  });
  answer.recording = recording;
  return recording;
}

/**
 * Runs when close begins and offers every answer already read. A run still running offers its
 * answers once its settled history read finds them.
 */
export function offerRelayDetachedAnswers(session: RelaySession): void {
  for (const answer of session.detachedAnswers?.values() ?? []) {
    void offerRelayDetachedAnswer(session, answer);
  }
}

/**
 * Reads the history of the runs a cancellation just aborted (their controller accepted the
 * abort): a run whose history holds a final keeps its intent, pinned to those finals, and offers
 * them, and only one whose readable history holds none releases its intent, so nothing it
 * commits afterwards is offered. Settles once every read, pin, and delete settled and rejects
 * when a pin or delete failed.
 */
export async function releaseCancelledRelayDetachedAnswers(
  session: RelaySession,
  runIds: readonly string[],
): Promise<void> {
  // Called in the aborts' own turn. The history read awaits the store, so an aborted run can
  // commit a final meanwhile; the read leaves out every final committed after this time.
  const abortedAtMs = Date.now();
  const reads = runIds.flatMap((runId) => {
    const answer = session.detachedAnswers?.get(runId);
    return answer ? [readRelayDetachedAnswer(session, answer, abortedAtMs)] : [];
  });
  const errors = (await Promise.allSettled(reads)).flatMap((result) =>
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
 * Releases the intents of consults a cancellation aborted while the session stays open, unless
 * their history already holds a final, so an answer committed afterwards is never offered. The
 * cancellation applied either way, so a failed delete only warns. A close waits for these.
 */
export function releaseCancelledConsultAnswers(
  session: RelaySession,
  runIds: readonly string[],
): Promise<void> {
  return releaseCancelledRelayDetachedAnswers(session, runIds).catch(() =>
    session.context.logGateway.warn(
      "talk ohr inbox: could not release the delivery intent of a cancelled consult; a later start can still deliver its answer",
    ),
  );
}

/**
 * Decides the inbox intent of the relay-tracked run a Talk Stop just aborted, as a relay
 * cancellation does, whichever entry selected the run: a relay's own steer, or the session-wide
 * `talk.client.steer`, which selects a run by its connection, also once its relay's detaching
 * close finished. Call in the abort's own turn.
 */
export function releaseAbortedRelayRunAnswers(runId: string): Promise<void> {
  const released = [...trackingRelaySessions].flatMap((session) =>
    session.detachedAnswers?.has(runId) ? [releaseCancelledConsultAnswers(session, [runId])] : [],
  );
  return Promise.all(released).then(() => {});
}

/**
 * Calls `done` in the same turn that finds no history read, intent release, staged-answer pin, or
 * answer write in flight, including those of runs that settle while close is still running, so
 * none can start in between. A tracked run with a read and no text still has that read in flight.
 * `done` receives each failed staged-answer pin it waited for; its callers report a failed read.
 */
export function whenRelayDetachedAnswersRecorded(
  session: RelaySession,
  done: (errors: unknown[]) => void,
  errors: unknown[] = [],
): void {
  const writes: Promise<void>[] = [];
  for (const answer of session.detachedAnswers?.values() ?? []) {
    const pending = answer.recording ?? (answer.text === undefined ? answer.reading : undefined);
    if (pending) {
      writes.push(pending.catch(() => {}));
    }
    if (answer.staging) {
      const staging = answer.staging;
      writes.push(
        staging.then(
          () => {
            if (answer.staging === staging) {
              answer.staging = undefined;
            }
          },
          (error: unknown) => {
            errors.push(error);
            if (answer.staging === staging) {
              answer.staging = undefined;
            }
          },
        ),
      );
    }
  }
  if (writes.length === 0) {
    done(errors);
    return;
  }
  void Promise.all(writes).then(() => whenRelayDetachedAnswersRecorded(session, done, errors));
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
      prepareTranscript(message, sourceText, write) {
        // Staged also after a detach and without an admitted transcript, so the run's inbox
        // entry carries every answer it prepared, even one whose own append fails or that the
        // transcript refused, and a cancellation's staged snapshot holds every answer prepared
        // before the abort. A final prepared after the run's accepted abort is never staged and
        // stays hidden in Chat, so no detaching close shows a cancelled answer; those staged
        // before the abort stay.
        const aborted = chat?.input.abortSignal.aborted === true;
        const staged = session.unspokenAnswers?.get(params.runId) ?? [];
        const text = extractAssistantPhaseText(message);
        if (
          !aborted &&
          isTalkAgentConsultFinalMessage(message) &&
          // A repeated prepare of the same answer stages it once; the inbox entry joins it once.
          !staged.some((entry) => entry.text === text)
        ) {
          const answer = structuredClone(message);
          const admitted = write?.refused ? undefined : transcriptSession;
          // One stable key per staged answer, so each answer of a steered run appends once.
          const eventId = `talk-detached:${session.id}:${params.runId}:${staged.length}`;
          // A close that already ran, a run without an admitted transcript, or an answer the
          // transcript refused (a blocking hook, a rebound session) appends nothing.
          const append = async (writer: ClientVoiceSessionWriter) => {
            if (!admitted) {
              return;
            }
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
          };
          staged.push({ text, append });
          (session.unspokenAnswers ??= new Map()).set(params.runId, staged);
          // Every answer staged so far is pinned to the run's intent at once, so a restart before
          // the run's history read recovers it with the history, also when its own append fails.
          // A failed pin keeps the earlier one; the next staged answer and the read pin it again.
          // A close waits for the latest pin and fails with it, so no answer only a pending pin
          // holds is lost to a crash after the close reported success.
          const tracked = session.detachedAnswers?.get(params.runId);
          if (tracked) {
            const staging: Promise<void> = tracked.pin({
              staged: stagedRelayAnswers(session, params.runId),
            });
            tracked.staging = staging;
            void staging.then(
              () => {
                if (tracked.staging === staging) {
                  tracked.staging = undefined;
                }
              },
              () => {
                // Keep a failed pin on the answer: a close that starts later still reports it.
              },
            );
            void staging.catch(() =>
              session.context.logGateway.warn(
                `talk ohr inbox: could not pin a staged answer for run ${params.runId}; its history read pins it again`,
              ),
            );
          }
        }
        // Speech owns Chat only while a detaching close can append the answer's visible copy; a
        // native delegation has no admitted transcript, so Chat keeps the run's own copy.
        return !aborted && (run.detached || !transcriptSession)
          ? message
          : prepareTalkAgentConsultTranscript(message, sourceText);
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
          await trackRelayDetachedAnswer(session, params.runId, chat);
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
