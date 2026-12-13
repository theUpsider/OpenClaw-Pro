import { withoutGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { getRuntimeConfigSnapshot } from "../../config/config.js";
import { isGoalWaitEnabled } from "../../config/sessions/goal-wait-config.js";
import { clearSessionGoalWait, getSessionGoal } from "../../config/sessions/goals.js";
import type { SessionGoal, SessionGoalWait } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runWithGatewayDetachedWorkAdmission } from "../../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
// Explicit, durable goal waits (opt-in `goal_wait`): the wait-aware prompt, the
// one in-process timer per session, and the idempotent reconciliation pass.
//
// Ownership is deliberately narrow. The goal store owns the persistent wait
// state; this module owns `is it pending / is it due / how do we wake`; the
// follow-up queue keeps custody of every automatic turn (the wake goes through
// the session-event dispatch, which is the existing owner of starting a turn in
// a session). There is no second scheduler and no second queue.
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { registerGoalWaitAdmittedStores } from "./goal-wait-admitted-stores.js";

const log = createSubsystemLogger("auto-reply/goal-wait");

/** Message in the wake prompt that names the deliberate wait and its budget. */
export const GOAL_WAIT_WAKE_MARKER = "You waited on purpose via goal_wait";
/** Message used when the wait budget forced the loop to continue instead. */
export const GOAL_WAIT_BUDGET_MARKER = "make progress, do not wait";

/** Bounded retry for a due wait whose wake was not durably accepted. */
const GOAL_WAIT_WAKE_RETRY_MS = 5_000;

/**
 * The global switch as it stands *now*. A timer outlives the run that armed it,
 * so a wake that is armed outside that run resolves the switch at fire time
 * instead of freezing the value it was armed with: with the switch off a stored
 * wait is inert (no suppression, no wake), exactly as the ADR promises. An
 * unprepared runtime config counts as off - the feature is opt-in.
 */
export function resolveGoalWaitRuntimeSwitch(): boolean {
  const cfg = getRuntimeConfigSnapshot();
  return cfg ? isGoalWaitEnabled(cfg) : false;
}

/** True while the goal is active and its wait has not expired. */
export function isGoalWaitPending(goal: SessionGoal | undefined, now: number): boolean {
  return Boolean(goal?.status === "active" && goal.wait && goal.wait.untilMs > now);
}

/** The expired wait of an active goal, when one is due for its single wake. */
export function resolveDueGoalWait(
  goal: SessionGoal | undefined,
  now: number,
): SessionGoalWait | undefined {
  return goal?.status === "active" && goal.wait && goal.wait.untilMs <= now ? goal.wait : undefined;
}

/**
 * The one wait-aware continuation prompt. The objective is echoed verbatim; the
 * wait is named so the resumed turn cannot mistake it for a stall.
 */
export function buildGoalWaitWakePrompt(params: {
  goal: SessionGoal;
  wait: SessionGoalWait;
  budgetExhausted?: boolean;
}): string {
  const expected = params.wait.expect ? `; expected: ${params.wait.expect}` : "";
  return [
    `Advance the active goal: ${params.goal.objective}`,
    `${GOAL_WAIT_WAKE_MARKER} (reason: ${params.wait.reason}${expected}); this is not a stall. Check whether the awaited condition holds now and finish the remaining work. Call goal_wait again only for a NEW reason with new evidence; waits are counted and budgeted.`,
    params.budgetExhausted ? `The wait budget is spent: ${GOAL_WAIT_BUDGET_MARKER}.` : "",
    "Verify the entire objective before marking the goal complete.",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * True only when automation stopped because the wait budget itself ran out. A
 * different attention kind (continuation budget, verification attempts) must not
 * tell the model that its wait budget is spent.
 */
export function isWaitBudgetExhausted(goal: SessionGoal | undefined): boolean {
  return goal?.attention?.reason === "wait-budget";
}

type GoalWaitTimerHandle = ReturnType<typeof setTimeout> & { unref?: () => void };
// One timer per session key, but each entry remembers the wait *instance* it was
// armed for (`setAtMs`). Cancellation is bound to that instance: a stale pass that
// lost the conditional clear must never cancel a newer wait's timer.
type GoalWaitTimer = {
  sessionKey: string;
  untilMs: number;
  /** Identity of the wait this timer belongs to (`wait.setAtMs`). */
  setAtMs?: number;
  handle: GoalWaitTimerHandle;
};

/** Identity of one stored wait, as the timer records it. */
export type GoalWaitTimerIdentity = { setAtMs?: number };

const timers = resolveGlobalSingleton(
  Symbol.for("openclaw.goalWaitTimers"),
  () => new Map<string, GoalWaitTimer>(),
  (current) => {
    for (const entry of current.values()) {
      clearTimeout(entry.handle);
    }
    current.clear();
  },
);

/**
 * Whether two timer records denote the same wait instance.
 *
 * An entry that records no instance (`setAtMs` absent) cannot be attributed to a
 * *different* wait, so it counts as replaceable: only a *known* mismatch blocks the
 * arm. That keeps the plain "one timer for this session" arming path working while
 * still protecting a newer wait whose instance is recorded.
 */
function sameGoalWaitInstance(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) {
    return true;
  }
  return a === b;
}

/**
 * Arms (or re-arms) the single in-process timer for a session's earliest due
 * wait. Timers are best-effort and process-local by design: the persisted wait
 * plus the reconciliation pass is the durable anchor, so a lost timer only
 * delays the wake until the next reconciliation.
 *
 * Replacement is bound to the wait instance, and to the *store*: a standing timer
 * keeps its slot only while it is still the wait the store holds. When the session
 * already holds a timer for a different instance this arm is normally refused
 * (returns `false`, standing timer untouched) so a late retry for a superseded wait
 * cannot strip a newer wait of its only in-process deadline. But a timer whose wait
 * the store has dropped or replaced (a status transition such as `/goal resume`
 * clears the wait without cancelling the process timer, and a new wait replaces it)
 * is stale: it must be released here, or it would block the wait that is actually
 * stored from ever arming. The caller names the stored instance with
 * `storedSetAtMs`; without that claim the conservative refusal stands. Returns
 * `true` when the timer was armed.
 */
export function armGoalWaitTimer(params: {
  sessionKey: string;
  untilMs: number;
  /** The wait this arm belongs to; recorded so a later arm/cancel can be bound to it. */
  setAtMs?: number;
  /**
   * Identity of the wait the *store* currently holds, when the caller knows it
   * (`null` = the store holds no wait at all). A standing timer whose wait is no
   * longer the stored one is released instead of blocking this arm. Left unset the
   * arm cannot vouch for the store, so the conservative refusal stands.
   */
  storedSetAtMs?: number | null;
  fire: () => void;
}): boolean {
  const standing = timers.get(params.sessionKey);
  if (standing && !sameGoalWaitInstance(standing.setAtMs, params.setAtMs)) {
    // The standing timer belongs to a different wait than this arm. It may only
    // keep its slot while it is still the *stored* wait; once the store dropped or
    // replaced it and this arm names the current one, the entry is stale and is
    // replaced below. When the caller names no stored wait, keep the refusal so a
    // late arm for a superseded wait never strips a newer wait of its deadline.
    const standingIsStored =
      params.storedSetAtMs === undefined
        ? true
        : params.storedSetAtMs !== null &&
          sameGoalWaitInstance(standing.setAtMs, params.storedSetAtMs);
    if (standingIsStored) {
      return false;
    }
  }
  // Same instance (or an unattributed standing entry): the previous arm is
  // replaced here. A *standalone* cancel is identity-bound too, so a pass that
  // might have lost the race to a newer wait must not tear that one down.
  cancelGoalWaitTimer(params.sessionKey);
  const delay = Math.max(0, Math.min(params.untilMs - Date.now(), 2_147_483_647));
  // The timeout is created outside the tool-caller identity on purpose: a timer
  // outlives the run that armed it, and that run's caller identity (its receipt
  // authority and approval signals) is closed long before the deadline. An
  // inherited identity makes the wake fail its own capture fence - measured as
  // "Session event producer no longer owns its invocation" - with nothing left
  // to retry once the wait had been cleared. Detaching at creation is what lets
  // the deadline deliver its wake at all.
  const handle = withoutGatewayToolCallerIdentity(() =>
    setTimeout(() => {
      const current = timers.get(params.sessionKey);
      // A superseded arm must not cancel a newer timer: only the winning handle
      // mutates the map or fires, so a late callback cannot cancel a new arm.
      if (current && current.handle !== handle) {
        return;
      }
      timers.delete(params.sessionKey);
      try {
        params.fire();
      } catch (error) {
        log.warn("goal wait timer fired into an error", {
          sessionKey: params.sessionKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }, delay),
  );
  // A pending timer must never hold the process open on its own.
  handle.unref?.();
  timers.set(params.sessionKey, {
    sessionKey: params.sessionKey,
    untilMs: params.untilMs,
    ...(params.setAtMs !== undefined ? { setAtMs: params.setAtMs } : {}),
    handle,
  });
  return true;
}

/**
 * Cancels the session's timer, but only when it belongs to the expected wait
 * instance. A pass that observed wait A and lost the conditional clear to a newer
 * wait B must not tear down B's timer: with an expected `setAtMs` given, an entry
 * armed for a different wait is left standing. Without an expectation the session
 * timer is cancelled unconditionally (the "no wait at all" path).
 */
export function cancelGoalWaitTimer(sessionKey: string, expected?: GoalWaitTimerIdentity): boolean {
  const existing = timers.get(sessionKey);
  if (!existing) {
    return false;
  }
  if (expected?.setAtMs !== undefined && existing.setAtMs !== expected.setAtMs) {
    return false;
  }
  clearTimeout(existing.handle);
  timers.delete(sessionKey);
  return true;
}

/** Test/observation helper: the armed deadline for a session, if any. */
export function peekGoalWaitTimer(sessionKey: string): number | undefined {
  return timers.get(sessionKey)?.untilMs;
}

export function disposeGoalWaitTimers(): void {
  for (const entry of timers.values()) {
    clearTimeout(entry.handle);
  }
  timers.clear();
}

/**
 * Identity of one stored wait, stable across every discovery pass.
 *
 * The timer, the turn gate and the startup scan can all observe the same wait;
 * they must not create three turns for it. The identity is derived from the exact
 * incarnation and wait observed in the store, so a later wait (a new deadline, a
 * re-arm, a replacement transcript) is a genuinely different identity while a
 * re-discovery of the same one reuses the same input identity, so two producers
 * do not start a second turn within one process run. That collapse is not carried
 * across a restart: a replay mints a fresh run id and the pending-input owner
 * refuses it (see `deliverGoalWaitWake`).
 */
export function buildGoalWaitWakeIdentity(params: {
  agentId: string;
  sessionKey: string;
  goalId: string;
  wait: Pick<SessionGoalWait, "setAtMs" | "untilMs">;
  sessionId?: string;
}): string {
  return [
    "goal-wait",
    "v1",
    params.agentId,
    params.sessionKey,
    params.sessionId ?? "",
    params.goalId,
    String(params.wait.setAtMs),
    String(params.wait.untilMs),
  ].join(":");
}

/** The wait a wake belongs to, plus the identity every producer must reuse. */
export type GoalWaitWakeInput = {
  goal: SessionGoal;
  wait: SessionGoalWait;
  sourceTurnId: string;
};

/** A wake seam reports false only when the wake was not durably accepted. */
type GoalWaitWake = (input: GoalWaitWakeInput) => Promise<boolean | void> | boolean | void;

/**
 * Runs one timer-driven reconciliation as Gateway-owned detached work.
 *
 * The deadline has no request of its own, so the callback must neither inherit
 * the arming invocation's caller identity nor be torn down with that request
 * scope. withoutGatewayToolCallerIdentity gives it a clean caller, and the
 * detached admission keeps the reconciliation inside the Gateway's
 * shutdown/restart accounting. A rejection is logged and left to the next
 * reconciliation pass instead of becoming an unhandled rejection.
 */
function runGoalWaitDetached(run: () => Promise<unknown>, sessionKey: string): void {
  void runWithGatewayDetachedWorkAdmission(
    () => withoutGatewayToolCallerIdentity(run),
    "goal-wait",
  ).catch((error: unknown) => {
    log.warn("goal wait timer reconciliation failed", {
      sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * Arms the process-local timer for a freshly stored wait. Its only job is to run
 * the reconciliation pass at the deadline; the persisted wait remains the anchor,
 * so a lost timer (restart, sleep) is repaired by the next reconciliation.
 *
 * The switch is resolved at fire time, never at arm time: an operator who turns
 * the feature off leaves every armed timer inert instead of waking a goal.
 */
export function armGoalWaitForSession(params: {
  sessionKey: string;
  storePath?: string;
  agentId: string;
  untilMs: number;
  /** Identity of the stored wait this arm belongs to (`wait.setAtMs`). */
  setAtMs?: number;
  /** Test seam; defaults to the live runtime switch. */
  isEnabled?: () => boolean;
  /** Test seam; defaults to the durable session-event wake. */
  wake?: GoalWaitWake;
}): void {
  const isEnabled = params.isEnabled ?? resolveGoalWaitRuntimeSwitch;
  if (params.storePath) {
    // Record the store that now holds a wait. The off -> on switch repair later
    // reconciles exactly the stores the Gateway admitted; recording one is inert
    // and keeps that set correct even when the store was admitted after startup.
    registerGoalWaitAdmittedStores([{ storePath: params.storePath, agentId: params.agentId }]);
  }
  armGoalWaitTimer({
    sessionKey: params.sessionKey,
    untilMs: params.untilMs,
    ...(params.setAtMs !== undefined ? { setAtMs: params.setAtMs } : {}),
    // The caller arms because the store now holds this wait instance (the tool
    // wrote it just before), so a standing timer for another instance is stale:
    // `/goal resume` or a clear may have dropped its wait without cancelling the
    // process timer, and that abandoned timer must not block this wait.
    ...(params.setAtMs !== undefined ? { storedSetAtMs: params.setAtMs } : {}),
    fire: () => {
      runGoalWaitDetached(
        () =>
          reconcileGoalWait({
            sessionKey: params.sessionKey,
            ...(params.storePath ? { storePath: params.storePath } : {}),
            agentId: params.agentId,
            enabled: isEnabled(),
            isEnabled,
            wake:
              params.wake ?? ((input) => wakeGoalWait(input, params.agentId, params.sessionKey)),
          }),
        params.sessionKey,
      );
    },
  });
}

/** The wake hook shared by the timer and the reconciliation pass. */
export async function wakeGoalWait(
  input: GoalWaitWakeInput,
  agentId: string,
  sessionKey: string,
): Promise<boolean> {
  const prompt = buildGoalWaitWakePrompt({
    goal: input.goal,
    wait: input.wait,
    budgetExhausted: isWaitBudgetExhausted(input.goal),
  });
  const accepted = await wakeGoalWaitThroughSessionEvent({
    agentId,
    sessionKey,
    prompt,
    sourceTurnId: input.sourceTurnId,
  });
  if (!accepted) {
    // A wait that could not be accepted must fail loudly upstream; the caller
    // keeps the stored wait so the next reconciliation can retry it.
    log.warn("goal wait wake was not accepted", { sessionKey });
  }
  return accepted;
}

export type GoalWaitReconcileOutcome =
  | "inert"
  | "none"
  | "waiting"
  | "woke"
  // The wake was attempted but not durably accepted; the wait stays stored.
  | "unaccepted"
  // Another discovery pass cleared the same wait first; it owns the delivery.
  | "stale"
  // The goal is not active: a wait never revives a stopped goal, so nothing is
  // delivered and no timer is armed (the stored wait is left for an explicit resume).
  | "inactive";

/** Outcome of one accept-then-clear handoff. */
export type GoalWaitDeliveryOutcome =
  // The durable input owner accepted this wake; the matching wait was cleared.
  | "accepted"
  // The wake was attempted but not durably accepted; the wait stays stored.
  | "unaccepted"
  // Another discovery pass cleared the same wait first; it owns the delivery.
  | "stale";

/**
 * The one durable handoff shared by every producer of a due wait: the arming
 * timer, the end-of-turn gate and the startup scan all stage the same wake and
 * clear the same wait here.
 *
 * The wake is enqueued first and the stored wait is dropped only once the
 * durable input owner reports the input accepted, with a conditional clear bound
 * to the exact observed wait and session incarnation. A wake that was not
 * accepted leaves the wait stored and re-arms a bounded retry, so no producer
 * ever clears a wait it did not hand off. Every producer of the same wait derives
 * the same identity, so two passes that both reach this point collapse onto one
 * durable input instead of starting two turns.
 */
export async function deliverGoalWaitWake(params: {
  sessionKey: string;
  storePath?: string;
  agentId: string;
  sessionId?: string;
  goal: SessionGoal;
  wait: SessionGoalWait;
  /** Test seam; defaults to the durable session-event wake. */
  wake?: GoalWaitWake;
  /** Test seam; defaults to the live runtime switch when this pass re-arms. */
  isEnabled?: () => boolean;
}): Promise<GoalWaitDeliveryOutcome> {
  const sourceTurnId = buildGoalWaitWakeIdentity({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    goalId: params.goal.id,
    wait: params.wait,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  });
  const wake =
    params.wake ??
    ((input: GoalWaitWakeInput) => wakeGoalWait(input, params.agentId, params.sessionKey));
  let accepted: boolean;
  try {
    accepted = (await wake({ goal: params.goal, wait: params.wait, sourceTurnId })) !== false;
  } catch (error) {
    log.warn("goal wait wake was rejected before acceptance", {
      sessionKey: params.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    accepted = false;
  }
  if (!accepted) {
    // Keep the wait and re-arm a bounded retry so this process does not wait for
    // fresh traffic to try again; the persisted wait remains the durable anchor.
    const isEnabled = params.isEnabled ?? resolveGoalWaitRuntimeSwitch;
    armGoalWaitTimer({
      sessionKey: params.sessionKey,
      untilMs: Date.now() + GOAL_WAIT_WAKE_RETRY_MS,
      setAtMs: params.wait.setAtMs,
      fire: () => {
        runGoalWaitDetached(
          () =>
            reconcileGoalWait({
              sessionKey: params.sessionKey,
              ...(params.storePath ? { storePath: params.storePath } : {}),
              agentId: params.agentId,
              enabled: isEnabled(),
              ...(params.isEnabled ? { isEnabled: params.isEnabled } : {}),
              // The retry reconciles the *store*, which may already hold a newer wait
              // than the one this pass observed. It must hand the reconciliation its
              // wake seam so a still-pending newer wait re-arms its own timer instead
              // of being left with none.
              wake,
            }),
          params.sessionKey,
        );
      },
    });
    return "unaccepted";
  }
  const { cleared } = await clearSessionGoalWait({
    sessionKey: params.sessionKey,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    goalId: params.goal.id,
    expectedSetAtMs: params.wait.setAtMs,
    expectedUntilMs: params.wait.untilMs,
    ...(params.sessionId ? { expectedSessionId: params.sessionId } : {}),
  });
  // Cancel only this wait's timer. A pass that lost the conditional clear to a
  // newer wait must not tear down that newer wait's timer: the cancel is bound to
  // the observed instance, so the replacement keeps its armed deadline.
  cancelGoalWaitTimer(params.sessionKey, { setAtMs: params.wait.setAtMs });
  // A pass that lost the conditional clear left the winner owning delivery.
  return cleared ? "accepted" : "stale";
}

/**
 * Reconciles one session's persisted wait. Idempotent by construction: the wake
 * is accepted first and the stored wait is cleared only afterwards, with a
 * conditional clear bound to the exact observed wait and session incarnation.
 * A restart that re-reads the store therefore either finds the wait still stored
 * (the wake never landed - retry) or finds the accepted input's own recovery path
 * (the wake landed - never a second turn for the same identity).
 *
 * `enabled` is the global switch: with it off a stored wait is inert (no
 * suppression and no wake), exactly like a goal that predates the feature.
 */
export async function reconcileGoalWait(params: {
  sessionKey: string;
  storePath?: string;
  /** Owning agent; derived from the session key when a caller omits it. */
  agentId?: string;
  enabled: boolean;
  /** Test seam; defaults to the live runtime switch when this pass re-arms. */
  isEnabled?: () => boolean;
  now?: number;
  /** Wake hook; the caller supplies the queue-owning path, this module never queues directly. */
  wake?: GoalWaitWake;
}): Promise<GoalWaitReconcileOutcome> {
  if (!params.enabled) {
    return "inert";
  }
  const now = params.now ?? Date.now();
  const snapshot = await getSessionGoal({
    sessionKey: params.sessionKey,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    now,
    persist: false,
  });
  const goal = snapshot.goal;
  if (!goal?.wait) {
    cancelGoalWaitTimer(params.sessionKey);
    return "none";
  }
  if (goal.status !== "active") {
    // A wait never revives a non-active goal (budget_limited, paused, usage_limited,
    // complete, blocked). Such a goal must never be woken: disarm any timer and
    // leave the stored wait untouched (an explicit /goal resume clears it, exactly
    // as the ADR says). Without this guard a stored wait on an inactive goal fell
    // straight through to delivery and woke an inactive goal.
    cancelGoalWaitTimer(params.sessionKey);
    return "inactive";
  }
  if (isGoalWaitPending(goal, now)) {
    if (params.wake) {
      // While the process runs, one timer targets the earliest due wait. The
      // re-armed pass re-resolves the switch when it fires, so the off state also
      // disarms a timer that an earlier, enabled pass put in place.
      const isEnabled = params.isEnabled ?? resolveGoalWaitRuntimeSwitch;
      armGoalWaitTimer({
        sessionKey: params.sessionKey,
        untilMs: goal.wait.untilMs,
        setAtMs: goal.wait.setAtMs,
        // This pass read the store and arms exactly the wait it found there, so a
        // standing timer for a different instance is no longer stored and is stale.
        storedSetAtMs: goal.wait.setAtMs,
        fire: () => {
          runGoalWaitDetached(
            () => reconcileGoalWait({ ...params, enabled: isEnabled() }),
            params.sessionKey,
          );
        },
      });
    }
    return "waiting";
  }
  const goalWait = goal.wait;
  const agentId = params.agentId ?? parseAgentSessionKey(params.sessionKey)?.agentId ?? "main";
  // Accept, then clear, through the one handoff every producer uses. The wake is
  // enqueued first and the stored wait is dropped only once the durable owner has
  // accepted it; a rejected wake keeps the wait stored and re-arms a bounded retry.
  const delivery = await deliverGoalWaitWake({
    sessionKey: params.sessionKey,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    agentId,
    ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
    goal,
    wait: goalWait,
    ...(params.wake ? { wake: params.wake } : {}),
    ...(params.isEnabled ? { isEnabled: params.isEnabled } : {}),
  });
  return delivery === "accepted" ? "woke" : delivery;
}

/**
 * The durable wake: one model-only session event through the existing dispatch
 * (which owns the follow-up queue), the same path watcher reconciliation uses.
 * Reports the durable acceptance: true only once the input owner adopted the
 * occurrence or committed it to the follow-up queue. The stable sourceTurnId is
 * the wait identity, so a second discovery of the same wait replays onto this
 * one durable input instead of starting another turn.
 */
export async function wakeGoalWaitThroughSessionEvent(params: {
  agentId: string;
  sessionKey: string;
  prompt: string;
  /** Stable wait identity; identical re-discovery must reuse this exact key. */
  sourceTurnId: string;
}): Promise<boolean> {
  const { enqueueSessionEventForHost, captureSessionEventTargetForHost } =
    await import("./session-event-handoff.js");
  const target = await captureSessionEventTargetForHost(params.agentId, params.sessionKey, {});
  if (!target.sessionId) {
    log.warn("goal wait wake had no session to wake", {
      sessionKey: params.sessionKey,
    });
    return false;
  }
  const receipt = enqueueSessionEventForHost(params.prompt, {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    source: "session_state",
    replyExpectation: "optional",
    expectedTarget: target,
    sourceTurnId: params.sourceTurnId,
  });
  // The wait may only be cleared once the wake is durably accepted; a rejection
  // or a settled failure must keep the stored wait for the next reconciliation.
  const acceptance = await receipt.accepted;
  if (!acceptance.ok) {
    log.warn("goal wait wake was not accepted", {
      sessionKey: params.sessionKey,
      error: acceptance.error,
    });
  }
  return acceptance.ok;
}
