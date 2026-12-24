/**
 * Keeps a claim valid while its worker demonstrably still owes a result, so that
 * waiting on a sub-agent or command is not mistaken for a dead worker.
 */
import type { WorkboardCard } from "@openclaw/workboard-contract";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import {
  readWorkboardLifecycleSessions,
  type WorkboardLifecycleSession,
} from "./lifecycle-sessions.js";

/** Ceiling on liveness-only renewal, measured from the worker's own last heartbeat. */
export const WORKBOARD_CLAIM_MAX_UNATTENDED_MS = 6 * 60 * 60 * 1000;

export type WorkboardWorkerLivenessProbe = (sessionKey: string) => Promise<boolean>;

/**
 * A worker is alive while it runs, or while it waits on something that will wake it.
 * A yielded pause alone proves nothing: its descendants may have died with a restart.
 */
async function isWorkboardWorkerSessionAlive(
  session: WorkboardLifecycleSession,
  hasPendingWake: WorkboardWorkerLivenessProbe | undefined,
): Promise<boolean> {
  if (session.hasActiveRun === true) {
    return true;
  }
  if (
    session.abortedLastRun ||
    session.restartRecoveryStatus === "tombstoned" ||
    session.status === "failed" ||
    session.status === "killed" ||
    session.status === "timeout"
  ) {
    return false;
  }
  // A yielded worker's descendants also count as active while merely paused, so
  // only the registry's reachable-wake answer proves that it can still resume.
  if (session.subagentRunState === "paused" && hasPendingWake) {
    return await hasPendingWake(session.key);
  }
  return session.hasActiveSubagentRun === true || (await hasPendingWake?.(session.key)) === true;
}

export function createWorkboardWorkerLivenessProbe(
  runtime: Pick<PluginRuntime, "gateway" | "subagent">,
): WorkboardWorkerLivenessProbe {
  return async (sessionKey) => {
    const snapshot = await readWorkboardLifecycleSessions(runtime.gateway, { sessionKey });
    // An agentless key that matches several owners cannot name one worker.
    const [session, ambiguous] = snapshot.sessions.filter(
      (entry) => entry.key === sessionKey || entry.key.endsWith(`:${sessionKey}`),
    );
    // Unknown is not dead: callers decide whether to wait or to report the failure.
    if (!snapshot.complete || ambiguous) {
      throw new Error("The worker session could not be read unambiguously.");
    }
    if (!session) {
      return false;
    }
    const hasPendingWake = runtime.subagent.hasPendingWake?.bind(runtime.subagent);
    return await isWorkboardWorkerSessionAlive(
      session,
      hasPendingWake && (async (key) => await hasPendingWake({ sessionKey: key })),
    );
  };
}

/** Running local claims past half their lease; fresher ones need no liveness read. */
export function workboardClaimNeedsRenewal(card: WorkboardCard, now: number): boolean {
  const claim = card.metadata?.claim;
  if (!claim?.expiresAt || card.status !== "running" || card.metadata?.archivedAt) {
    return false;
  }
  const ttlMs = claim.ttlMs ?? claim.expiresAt - claim.lastHeartbeatAt;
  return (
    card.metadata?.automation?.dispatchMode !== "external" &&
    claim.expiresAt - now < ttlMs / 2 &&
    claim.expiresAt < claim.lastHeartbeatAt + WORKBOARD_CLAIM_MAX_UNATTENDED_MS
  );
}
