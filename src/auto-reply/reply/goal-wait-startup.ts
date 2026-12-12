// Startup reconciliation for persisted goal waits.
//
// The in-process timer that targets a due wait dies with the process, but the
// wait itself is session state in the store. Without this pass a restart would
// leave a persisted wait with no timer: the deadline would only be noticed by a
// later turn, and a goal with no further turn would stall silently - exactly the
// failure class the feature removes. This pass re-arms a timer for every still
// pending wait and wakes exactly one continuation for every wait whose deadline
// already passed.
//
// It is idempotent by construction: `reconcileGoalWait` accepts the wake first
// and clears the due wait only afterwards, with a conditional clear bound to the
// observed incarnation and `setAtMs`/`untilMs`. A second pass therefore either
// finds the wait still stored (the wake never landed - retry) or its identity
// already accepted (the durable input owner replays it, never a second turn).
// With the global switch off the whole pass is skipped, so a stored wait stays
// inert and startup costs nothing for the default configuration.
import { listSessionEntriesCore } from "../../config/sessions/session-accessor.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { GoalWaitWakeInput } from "./goal-wait.js";
import { reconcileGoalWait, wakeGoalWait } from "./goal-wait.js";

const log = createSubsystemLogger("auto-reply/goal-wait");

export type GoalWaitStartupOutcome = {
  /** Sessions of this store that carry an active goal with a stored wait. */
  scanned: number;
  /** Waits still in the future; their process timer was re-armed. */
  pending: number;
  /** Waits whose deadline had passed; one continuation each was enqueued. */
  woke: number;
};

/**
 * Reconciles every persisted goal wait of one session store.
 *
 * Called from the Gateway's session startup maintenance for each admitted store
 * with the global switch resolved once. Never throws: a store that cannot be
 * listed is logged and skipped, because a failed reconciliation must not fail
 * startup - the next admitted turn still reconciles that session.
 */
export async function reconcileGoalWaitsForStore(params: {
  storePath: string;
  agentId: string;
  enabled: boolean;
  now?: number;
  /** Test seam; defaults to the durable session-event wake. */
  wake?: (input: GoalWaitWakeInput) => Promise<boolean | void> | boolean | void;
}): Promise<GoalWaitStartupOutcome> {
  const outcome: GoalWaitStartupOutcome = { scanned: 0, pending: 0, woke: 0 };
  if (!params.enabled) {
    return outcome;
  }
  let entries: ReturnType<typeof listSessionEntriesCore>;
  try {
    entries = listSessionEntriesCore({ storePath: params.storePath });
  } catch (error) {
    log.warn("goal wait startup reconciliation could not list the session store", {
      storePath: params.storePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return outcome;
  }
  for (const { sessionKey, entry } of entries) {
    const goal = entry.goal;
    if (goal?.status !== "active" || !goal.wait) {
      continue;
    }
    outcome.scanned += 1;
    const result = await reconcileGoalWait({
      sessionKey,
      storePath: params.storePath,
      agentId: params.agentId,
      enabled: true,
      ...(params.now !== undefined ? { now: params.now } : {}),
      wake: params.wake ?? ((input) => wakeGoalWait(input, params.agentId, sessionKey)),
    });
    if (result === "waiting") {
      outcome.pending += 1;
    } else if (result === "woke") {
      outcome.woke += 1;
    }
  }
  return outcome;
}
