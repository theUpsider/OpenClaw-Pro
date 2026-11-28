import type { SessionEntry } from "../../config/sessions/types.js";

export type GoalContinuation = Pick<SessionEntry, "sessionId" | "lifecycleRevision"> & {
  goalId: string;
  workerGoal?: true;
  localCodexGoal?: true;
  /**
   * Bounded recovery bookkeeping for one queued wake: how many times admission
   * deferred this exact continuation at a transient gate. Lives on the
   * continuation (inside the queued run) so every drain retry of the same item
   * counts, while a fresh continuation turn starts again at zero.
   */
  wakeDeferrals?: number;
};
