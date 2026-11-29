import { hasCompletionMessageSessionSpawn } from "../../agents/accepted-session-spawn.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import {
  isGoalContinuationBudgetExhausted,
  resolveArmedGoalVerification,
} from "../../config/sessions/goal-verification-gate.js";
import { accountSessionGoalUsage } from "../../config/sessions/goals-transitions.js";
import { advanceSessionGoalContinuation } from "../../config/sessions/goals.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getInProcessGatewayRequestContext } from "../../plugins/runtime/gateway-request-scope.js";
import {
  hasSessionControllerQueuedWork,
  withSessionControllerSource,
} from "../../sessions/session-controller.context.js";
import {
  runAfterReplyOperationClear,
  type ReplyOperation,
} from "../../sessions/session-controller.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
  bindSessionControllerSource,
  type SessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { formatSystemTurnPrompt } from "../../sessions/system-turn-prompt.js";
import { transferCommandOwnerAuthorityToSuccessor } from "../command-owner-authority.js";
import { createGoalContinuationReturnScope } from "./goal-continuation-return.js";
import type { GoalContinuation } from "./goal-continuation.types.js";
import {
  decideGoalTurnEndContinuation,
  type DecideGoalTurnEndParams,
  type GoalTurnEndDecision,
} from "./goal-verification-coordinator.js";
import { refreshActiveGoalContext } from "./inbound-meta.js";
import { scheduleFollowupDrain } from "./queue/drain.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";
import { isFollowupRunAborted, type FollowupRun, type QueueSettings } from "./queue/types.js";
import { buildTranscriptFollowupRun } from "./transcript-followup-run.js";

const goalVerificationLog = createSubsystemLogger("auto-reply/goal-verification");

/**
 * FAIL-OPEN boundary for the opt-in verification gate: verification decides
 * whether a goal may complete, never whether the session's turn survives. Any
 * bookkeeping failure (a store write after a verifier timeout, a registry error)
 * is logged and the turn continues exactly as it would have without the gate —
 * no completion authorized, no stuck session, no rejected finalization.
 */
async function goalTurnEndDecisionBeforeQueue(
  params: DecideGoalTurnEndParams,
): Promise<GoalTurnEndDecision> {
  try {
    return await decideGoalTurnEndContinuation(params);
  } catch (error) {
    goalVerificationLog.warn("goal verification bookkeeping failed; continuing today's flow", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { queue: true };
  }
}

export type { GoalContinuation } from "./goal-continuation.types.js";

/** Selects supported Codex placement facts; execution still acquires a fresh turn claim. */
async function resolveCodexGoalPlacement(params: {
  agentId?: string;
  sessionKey: string;
  sessionId: string;
  requiresWorker?: boolean;
}): Promise<"local" | "worker" | undefined> {
  const harness = getRegisteredAgentHarness("codex")?.harness;
  if (!harness) {
    return undefined;
  }
  const service = getInProcessGatewayRequestContext()?.workerSessionPlacementService;
  const prepared = await service?.prepareSessionPlacement?.(params.sessionId);
  if (!prepared) {
    return params.requiresWorker ? undefined : "local";
  }
  try {
    const pending = prepared.prepareRead();
    if (pending) {
      await pending;
    }
    const placement = prepared.current();
    if (!placement) {
      return params.requiresWorker ? undefined : "local";
    }
    if (
      placement.agentId !== params.agentId ||
      placement.sessionKey !== params.sessionKey ||
      placement.sessionId !== params.sessionId
    ) {
      return undefined;
    }
    if (placement.state === "local") {
      return params.requiresWorker ? undefined : "local";
    }
    return placement.executionMode === "remote-exec" &&
      harness.cloudPlacement?.mode === "remote-exec"
      ? "worker"
      : undefined;
  } finally {
    prepared.release();
  }
}

export function isGoalContinuationCurrent(
  continuation: GoalContinuation,
  entry: SessionEntry | undefined,
): boolean {
  const goal = entry && accountSessionGoalUsage(entry, Date.now());
  return Boolean(
    entry &&
    goal?.id === continuation.goalId &&
    goal.status === "active" &&
    !entry.abortedLastRun &&
    (entry.agentHarnessId === undefined ||
      entry.agentHarnessId === "openclaw" ||
      (entry.agentHarnessId === "codex" &&
        (continuation.workerGoal === true || continuation.localCodexGoal === true))),
  );
}

/** Revalidates Codex placement at admission; built-in runs have no placement marker. */
export async function isGoalContinuationPlacementCurrent(params: {
  continuation: GoalContinuation;
  agentId?: string;
  sessionKey: string;
  hasOperatorAuthority: boolean;
  requiresWorker: boolean;
}): Promise<boolean> {
  const { continuation } = params;
  if (!continuation.workerGoal && !continuation.localCodexGoal) {
    return true;
  }
  // Local continuations reuse the admitted source, just like built-in turns.
  // Only remote execution needs a Gateway operator capability for placement.
  if (continuation.workerGoal && !params.hasOperatorAuthority) {
    return false;
  }
  if (continuation.localCodexGoal && params.requiresWorker) {
    return false;
  }
  const placement = await resolveCodexGoalPlacement({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId: continuation.sessionId,
    requiresWorker: continuation.workerGoal === true,
  });
  return continuation.workerGoal ? placement === "worker" : placement === "local";
}

function isGoalContinuationOutcome(result: EmbeddedAgentRunResult): boolean {
  const meta = result.meta;
  return (
    (meta.stopReason === "end_turn" || meta.stopReason === "stop") &&
    !meta.aborted &&
    !meta.error &&
    !meta.timeoutPhase &&
    !meta.yielded &&
    !meta.continuationPending &&
    !meta.pendingToolCalls?.length &&
    !hasCompletionMessageSessionSpawn(result.acceptedSessionSpawns) &&
    !result.didSendDeterministicApprovalPrompt &&
    !result.payloads?.some((payload) => payload.isError)
  );
}

/**
 * Re-enqueue safety net for an active Goal whose turn ended without an automatic
 * continuation.
 *
 * Upstream semantics are that a real user turn displaces a queued automatic
 * Goal nudge ("Automatic Goal work must not consume the last slot needed by real
 * input", `enqueue.ts`) and that the turn which displaced it re-triggers the
 * Goal. Today that re-trigger runs only when the displacing turn ends `ok` and
 * only through `enqueueGoalContinuation`, so a turn that ends
 * aborted/errored/timed-out can end with the Goal neither continued nor
 * re-armed — the loop strands until a human resumes it.
 *
 * This closes that hole by reusing the queue custody path, not by adding a
 * scheduler. It enqueues at most one ordinary continuation and only when all of
 * the following hold:
 *   * the turn produced no continuation outcome (aborted/error/timeout),
 *   * the turn did not `sessions_yield`: a yielded turn already owns a wake (the
 *     spawned children or a background command), so re-triggering here is the
 *     one case to exclude — it would race the children and repeat to the budget;
 *   * no other continuation owner exists for it (a yielded continuation pending
 *     on children, or a completion-message spawn), so the net never double-runs,
 *   * the Goal is still active and current for this session (identity, lifecycle
 *     and runtime harness), so paused/cleared/replaced goals are never resumed —
 *     this is checked before the budget is spent,
 *   * no unsettled requester children (their own child-settle wake re-attempts),
 *   * the session is not Stop-aborted (`abortedLastRun`) — that is a deliberate
 *     user stop and must not be overridden,
 *   * nothing is already pending or queued for this session (no double enqueue), and
 *   * the continuation budget is not exhausted (bounded by the same counter the
 *     coordinator spends, when the goal is armed).
 *
 * Scope and budget semantics, stated honestly:
 *   * This net is reached only from a `settled` run (`agent-runner-execute.ts`).
 *     A run that ends `aborted` or `rejected` at the operation level (Stop,
 *     Restart, Supersede) returns before finalization and never reaches it.
 *   * An exhausted budget ends the loop **silently here** — the net simply
 *     refuses. It does not stop visibly, and for an unarmed Goal the coordinator
 *     never counts turns at all, so the 12-turn counter acts as a lifetime
 *     contingent for that Goal until an explicit resume resets it.
 */
export async function enqueueGoalRetriggerOnIncompleteTurn(params: {
  base: FollowupRun;
  result: EmbeddedAgentRunResult;
  sessionKey: string;
  storePath: string;
  queueKey: string;
  settings: QueueSettings;
  initialGoalId?: string;
  operation: ReplyOperation;
  runFollowup: (run: FollowupRun) => Promise<void>;
}): Promise<boolean> {
  // The ordinary completion path above already owns a settled continuation outcome.
  if (isGoalContinuationOutcome(params.result)) {
    return false;
  }
  const meta = params.result.meta;
  // A continuation pending on children, or a completion-message spawn, has its
  // own wake owner; re-enqueueing here would run a second goal turn.
  if (
    meta?.continuationPending === true ||
    hasCompletionMessageSessionSpawn(params.result.acceptedSessionSpawns) ||
    params.result.didSendDeterministicApprovalPrompt === true
  ) {
    return false;
  }
  // `sessions_yield` ends a turn only when something still owns its wake — the
  // spawned children (or a background command with a wake). Such a turn always
  // has a wake owner already, so it is exactly the case in which this net must
  // never fire: doing so would run a Goal turn immediately, while the children
  // are still working, and (because the model then yields again) repeat up to the
  // continuation budget. The child-settle wake re-attempts the Goal afterwards.
  if (meta?.yielded === true) {
    return false;
  }
  const entry = await readSessionEntryReadOnlyInWorker({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
  });
  const goal = entry?.goal;
  // Goal identity/status and the one-shot attention marker. `abortedLastRun` is
  // not duplicated here: it is owned by the currentness gate below, which runs
  // before the budget is spent.
  if (
    !entry ||
    !goal ||
    goal.status !== "active" ||
    goal.id !== (params.initialGoalId ?? goal.id) ||
    goal.attention !== undefined
  ) {
    return false;
  }
  if (
    isFollowupRunAborted(params.base) ||
    params.operation.abortSignal.aborted ||
    hasSessionControllerQueuedWork(
      params.storePath,
      [params.sessionKey, entry.sessionId],
      params.base.run.agentId,
    )
  ) {
    return false;
  }
  // Unsettled requester children are a transient gate, exactly as in the
  // ordinary path: the requester's own child-settle wake re-attempts this
  // session once they finish, so refusing here is recoverable, not a silent stop.
  const { listUnsettledRequesterChildren } =
    await import("../../agents/subagents/registry/subagent-registry.js");
  if (
    (
      await listUnsettledRequesterChildren({
        requesterSessionKey: params.sessionKey,
        requesterAgentId: params.base.run.agentId,
      })
    ).length > 0
  ) {
    return false;
  }
  const continuation: GoalContinuation = {
    sessionId: entry.sessionId,
    lifecycleRevision: entry.lifecycleRevision,
    goalId: goal.id,
  };
  // Currentness (Goal identity/lifecycle and runtime harness) is checked BEFORE
  // the budget is spent. A Goal that is no longer current — in particular a
  // codex-harness session with no matched placement marker — must never consume
  // a continuation turn without enqueueing one.
  if (!isGoalContinuationCurrent(continuation, entry)) {
    return false;
  }
  const { settings } = resolveArmedGoalVerification({
    cfg: params.base.run.config ?? {},
    goal,
  });
  if (
    isGoalContinuationBudgetExhausted({
      goal,
      maxContinuationTurns: settings.maxContinuationTurns,
    })
  ) {
    return false;
  }
  // A `drop` disposition means the source turn's reply must not be carried into
  // a successor; the net must discard the nudge rather than resurrect it, exactly
  // as the ordinary path does. Checked before the budget is spent so a discarded
  // nudge never burns a continuation unit.
  const source = params.base.queuedFollowupReplyDisposition;
  if (source?.kind === "drop") {
    return false;
  }
  // Spend the same counter the coordinator spends; a cap reached between the
  // read above and here (a concurrent turn) is honored too and stays silent —
  // the durable `continuation-budget` attention marker already owns that stop.
  // It is reached only after every earlier gate passed, so a refused re-enqueue
  // no longer burns a budget unit.
  const advance = await advanceSessionGoalContinuation({
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    goalId: goal.id,
    maxTurns: settings.maxContinuationTurns,
  });
  if (advance.status !== "advanced") {
    return false;
  }
  const cancellation = new AbortController();
  const transcript = buildTranscriptFollowupRun(params.base, {
    prompt:
      "Advance the active goal; keep it active until fully achieved. Use the current goal context, and verify the entire objective before marking it complete.",
    sourceTool: "session_goal_continue",
    expiredSkillAuthoringMessage:
      "Skill authoring requires a fresh user request after the previous turn settled.",
  });
  // A session-event turn (for example a background exec completion) owns an
  // occurrence-scoped signal, settlement hooks, and one-shot source delivery that
  // all end when the event settles. The Goal turn outlives that occurrence, so
  // the net mirrors the ordinary path: it drops the event execution, moves
  // inherited owner authority to the requester's own live check, and resets the
  // source delivery disposition so the nudge is not treated as the event turn.
  const sourceEvent = params.base.run.internalEventExecution;
  const sourceSignal = sourceEvent ? undefined : params.base.abortSignal;
  let run = transcript.run;
  if (sourceEvent) {
    run = {
      ...transcript.run,
      internalEventExecution: undefined,
      sessionEventOrigin: sourceEvent.deliver === false ? { deliver: false } : {},
    };
    if (transferCommandOwnerAuthorityToSuccessor(run) === "removed") {
      run.senderIsOwner = false;
    }
  }
  const nudge: FollowupRun = {
    ...transcript,
    run,
    ...(sourceEvent ? { queuedFollowupReplyDisposition: undefined } : {}),
    goalContinuation: continuation,
    prompt: formatSystemTurnPrompt(
      "Advance the active goal; keep it active until fully achieved. Use the current goal context, and verify the entire objective before marking it complete.",
    ),
    summaryLine: "goal-continuation",
    messageId: [
      "goal-retrigger",
      continuation.sessionId,
      continuation.goalId,
      params.operation.sessionId,
      params.result.meta?.stopReason ?? params.operation.result?.kind ?? "undecided",
    ].join(":"),
    abortSignal: sourceSignal
      ? AbortSignal.any([sourceSignal, cancellation.signal])
      : cancellation.signal,
    controllerInput: undefined,
    strandedReplyRetry: undefined,
    stalledTurnRecovery: undefined,
  };
  const enqueued = enqueueFollowupRun(
    params.queueKey,
    nudge,
    params.settings,
    "message-id",
    params.runFollowup,
    false,
    { storePath: params.storePath },
  );
  if (enqueued) {
    // This net runs precisely when the turn ended *without* a continuation
    // outcome, so the operation is already terminal when the nudge is queued —
    // `failed` after `terminalRunFailed` (error/timeout, B9) or null for an ok
    // turn with non-outcome meta. Copying the ordinary path's "must be completed"
    // assertion here would abort the nudge we just queued and burn a budget unit
    // for nothing, leaving failed turns silently spending the Goal's budget.
    // Invalidate the queued candidate only on a result that supersedes it: an
    // abort, or a failure that arrived *after* the enqueue. A `completed` result
    // keeps it, and a failure already present at enqueue is the very case this
    // net exists for.
    const resultAtEnqueue = params.operation.result?.kind ?? null;
    runAfterReplyOperationClear(params.operation, () => {
      const resultNow = params.operation.result?.kind ?? null;
      if (resultNow === "aborted" || (resultNow === "failed" && resultAtEnqueue !== "failed")) {
        cancellation.abort();
      }
    });
  }
  return enqueued;
}

/** Queue custody, not a second scheduler, owns every automatic Goal turn. */
type GoalContinuationParams = {
  base: FollowupRun;
  result: EmbeddedAgentRunResult;
  initialGoalId?: string;
  expectedSession: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  sessionKey: string;
  storePath: string;
  reader?: SessionEntryCohortReader;
  queueKey: string;
  settings: QueueSettings;
  sourceRunId: string;
  operation: ReplyOperation;
  isCurrent?: () => boolean;
  controllerInput?: SessionControllerInput;
  runFollowup: (run: FollowupRun) => Promise<void>;
  /**
   * Delivers the one-time "needs attention" notice when automation stops.
   * Callers route it through their own visible delivery path; absence only
   * affects a stopped loop's notice, never the goal state itself.
   */
  onNotice?: (text: string) => void | Promise<void>;
};

export async function enqueueGoalContinuation(params: GoalContinuationParams): Promise<boolean> {
  const eligible = () =>
    params.isCurrent?.() !== false &&
    !params.controllerInput?.abortSignal.aborted &&
    !params.operation.abortSignal.aborted &&
    params.operation.result?.kind !== "failed" &&
    params.operation.result?.kind !== "aborted" &&
    !isFollowupRunAborted(params.base) &&
    !hasSessionControllerQueuedWork(
      params.storePath,
      [params.sessionKey, params.expectedSession.sessionId],
      params.base.run.agentId,
    );
  if (!isGoalContinuationOutcome(params.result) || !eligible()) {
    return false;
  }
  // Unsettled requester children are a *transient* gate: the requester's own
  // child-settle wake re-attempts this session once they finish, so refusing the
  // nudge here is recoverable rather than a silent stop. The re-enqueue net
  // (finalizeReplyAgentRun) is what re-triggers the goal once that wake's turn
  // ends. (Admission has no child gate of its own; it only discards a wake whose
  // goal is no longer current or whose queue holds newer input.)
  const { listUnsettledRequesterChildren } =
    await import("../../agents/subagents/registry/subagent-registry.js");
  const children = await listUnsettledRequesterChildren({
    requesterSessionKey: params.sessionKey,
    requesterAgentId: params.base.run.agentId,
  });
  if (children.length > 0 || !eligible()) {
    return false;
  }
  const entry = await readSessionEntryReadOnlyInWorker(
    { storePath: params.storePath, sessionKey: params.sessionKey },
    undefined,
    params.reader,
  );
  params.base.operatorAuthority?.assertCurrent();
  if (!eligible() || !entry?.goal) {
    return false;
  }
  const codexPlacement =
    entry.agentHarnessId === "codex"
      ? await resolveCodexGoalPlacement({
          agentId: params.base.run.agentId,
          sessionKey: params.sessionKey,
          sessionId: params.expectedSession.sessionId,
          requiresWorker: Boolean(params.base.run.config?.cloudWorkers?.requiredProfile),
        })
      : undefined;
  if (
    entry.agentHarnessId === "codex" &&
    (!codexPlacement || (codexPlacement === "worker" && !params.base.operatorAuthority))
  ) {
    return false;
  }
  params.base.operatorAuthority?.assertCurrent();
  if (!eligible()) {
    return false;
  }
  const continuation: GoalContinuation = {
    ...params.expectedSession,
    goalId: params.initialGoalId ?? entry.goal.id,
    ...(codexPlacement === "worker" ? { workerGoal: true as const } : {}),
    ...(codexPlacement === "local" ? { localCodexGoal: true as const } : {}),
  };
  if (!isGoalContinuationCurrent(continuation, entry)) {
    return false;
  }
  const source = params.base.queuedFollowupReplyDisposition;
  if (source?.kind === "drop") {
    return false;
  }
  // Adversarial completion verification (opt-in; no I/O when the gate is off).
  // A non-passing verdict replaces the nudge with the missing points, and an
  // exhausted budget stops automation with a one-time visible notice.
  const decision = await goalTurnEndDecisionBeforeQueue({
    cfg: params.base.run.config ?? {},
    agentId: params.base.run.agentId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    goal: entry.goal,
    result: params.result,
    executor: { provider: params.base.run.provider, model: params.base.run.model },
    // A continuation keeps its verdict; a user turn invalidates a stored one.
    goalContinuation: params.base.goalContinuation !== undefined,
    signal: params.operation.abortSignal,
  });
  if (!decision.queue) {
    if (decision.notice) {
      // Best-effort: the attention marker is already durable and the goal status
      // surfaces it, so only the first caller reaches here. A delivery failure is
      // recorded rather than swallowed — the stop must stay diagnosable — and it
      // must never turn a stopped loop into a failed turn.
      try {
        await params.onNotice?.(decision.notice);
      } catch (error) {
        goalVerificationLog.warn("goal stopped-loop notice could not be delivered", {
          sessionKey: params.sessionKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return false;
  }
  const base = params.base;
  const cancellation = new AbortController();
  const transcript = buildTranscriptFollowupRun(base, {
    prompt:
      "Advance the active goal; keep it active until fully achieved. Use the current goal context, and verify the entire objective before marking it complete.",
    sourceTool: "session_goal_continue",
    expiredSkillAuthoringMessage:
      "Skill authoring requires a fresh user request after the previous turn settled.",
  });
  // A session-event turn (for example a background exec completion) owns an
  // occurrence-scoped signal, settlement hooks, and one-shot source delivery that
  // all end when the event settles. The Goal turn outlives that occurrence, so it
  // keeps only its own cancellation and the session's ordinary routed delivery.
  // It still is not an authenticated channel turn, so the event origin and its
  // explicit delivery suppression stay on the run as data, and inherited owner
  // authority moves to the requester's own live check.
  const sourceEvent = base.run.internalEventExecution;
  const sourceSignal = sourceEvent ? undefined : base.abortSignal;
  let run = transcript.run;
  if (sourceEvent) {
    run = {
      ...transcript.run,
      internalEventExecution: undefined,
      sessionEventOrigin: sourceEvent.deliver === false ? { deliver: false } : {},
    };
    if (transferCommandOwnerAuthorityToSuccessor(run) === "removed") {
      run.senderIsOwner = false;
    }
  }
  const nudge: FollowupRun = {
    ...transcript,
    run,
    ...(sourceEvent ? { queuedFollowupReplyDisposition: undefined } : {}),
    goalContinuation: continuation,
    prompt:
      decision.promptOverride ??
      formatSystemTurnPrompt(
        "Advance the active goal; keep it active until fully achieved. Use the current goal context, and verify the entire objective before marking it complete.",
      ),
    summaryLine: "goal-continuation",
    messageId: ["goal", continuation.sessionId, continuation.goalId, params.sourceRunId].join(":"),
    abortSignal: sourceSignal
      ? AbortSignal.any([sourceSignal, cancellation.signal])
      : cancellation.signal,
    controllerInput: params.controllerInput,
    strandedReplyRetry: undefined,
    stalledTurnRecovery: undefined,
  };
  if (params.controllerInput) {
    bindSessionControllerSource(params.controllerInput, nudge);
  }
  const enqueued = enqueueFollowupRun(
    params.queueKey,
    nudge,
    params.settings,
    "message-id",
    params.runFollowup,
    false,
    { storePath: params.storePath },
  );
  if (enqueued) {
    // Model completion precedes source delivery. A later terminal handling failure
    // invalidates this queued candidate before the existing owner starts its drain.
    runAfterReplyOperationClear(params.operation, () => {
      if (params.operation.result?.kind !== "completed") {
        cancellation.abort();
      }
    });
  }
  return enqueued;
}

/** The queue owner retains only the return from an admitted built-in chat Goal. */
export function createGoalContinuationReturn(
  params: Omit<GoalContinuationParams, "result" | "sourceRunId"> | undefined,
): <T>(run: () => T) => T {
  if (!params) {
    return (run) => run();
  }
  return createGoalContinuationReturnScope({
    base: params.base,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    expectedSession: {
      sessionId: params.expectedSession.sessionId,
      lifecycleRevision: params.expectedSession.lifecycleRevision,
    },
    initialGoalId: params.initialGoalId,
    operation: params.operation,
    context: (continuation, entry, existing) =>
      isGoalContinuationCurrent(continuation, entry)
        ? refreshActiveGoalContext(existing, entry)
        : undefined,
    async resume({ continuation, base, runId, result, isCurrent }) {
      // The controller sees this pending input before admission reads yield to Stop.
      const input = reserveSessionControllerSource(params.queueKey, {
        policy: params.settings,
        target: captureSessionTarget({
          storeScope: params.storePath,
          sessionKey: params.sessionKey,
          agentId: base.run.agentId,
          incarnation: continuation.sessionId,
        }),
        adapter: {
          scope: params.storePath,
          authority: base.operatorAuthority,
          signal: base.abortSignal,
        },
      });
      let enqueued = false;
      try {
        enqueued = await withSessionControllerSource(input, () =>
          enqueueGoalContinuation({
            ...params,
            base,
            result,
            sourceRunId: runId,
            expectedSession: continuation,
            initialGoalId: continuation.goalId,
            reader: undefined,
            controllerInput: input,
            isCurrent,
          }),
        );
        if (enqueued) {
          scheduleFollowupDrain(params.queueKey, params.runFollowup);
        }
      } finally {
        if (!enqueued) {
          retireSessionControllerInput(input);
        }
      }
    },
  });
}
