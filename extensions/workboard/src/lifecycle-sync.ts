import { AsyncResource } from "node:async_hooks";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import {
  isAgentLifecycleYieldedWaiting,
  resolveAgentRunLifecycleTerminalFacts,
} from "openclaw/plugin-sdk/agent-lifecycle";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { OpenClawPluginApi, OpenClawPluginService } from "../api.js";
import {
  cleanupWorkboardCardWorktree,
  isWorkboardWorktreeCleanupCandidate,
  type WorkboardWorktreeCleanupRuntime,
} from "./dispatcher-workspace.js";
import { isWorkboardCardStarting } from "./dispatcher.js";
import { reconcileDanglingWorkboardSession } from "./lifecycle-dangling.js";
import {
  readWorkboardLifecycleSessions,
  type WorkboardLifecycleSession,
  type WorkboardLifecycleSessionReadOptions,
  type WorkboardLifecycleSessionSnapshot,
  type WorkboardLifecycleSweep,
} from "./lifecycle-sessions.js";
import {
  workboardCardMatchesLifecycleLink,
  workboardCardSessionLookupKey,
} from "./session-link.js";
import { cardRunId, cardSessionKey, latestRunningAttempt } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

const WORKBOARD_LIFECYCLE_SWEEP_MS = 60_000;
const WORKBOARD_STALE_SESSION_MS = 30 * 60 * 1000;
const WORKBOARD_WORKTREE_CLEANUP_SWEEP_LIMIT = 32;
const CLEANUP_MAX_DELAY_MS = 60 * 60_000;

function cleanupBinding(card: WorkboardCard) {
  const workspace = card.metadata?.automation?.workspace;
  return JSON.stringify([
    workspace?.path,
    workspace?.branch,
    workspace?.sourcePath,
    workspace?.sourceBranch,
  ]);
}
const workboardLifecycleGatewayState = resolveGlobalSingleton<{
  ready: boolean;
  abortSignal?: AbortSignal;
  onRunSettled?: WorkboardRunSettledHandler;
}>(
  Symbol.for("openclaw.workboard.lifecycleGatewayState"),
  () => ({ ready: false }),
  (state) => {
    state.ready = false;
    state.abortSignal = undefined;
    state.onRunSettled = undefined;
  },
);

type WorkboardLifecycleSync = Parameters<WorkboardStore["syncLifecycle"]>[1];
type WorkboardLifecycleObservation = Partial<
  Pick<WorkboardLifecycleSync, "sourceUpdatedAt" | "stale">
> & {
  state: keyof typeof LIFECYCLE_TARGETS;
};

function sessionProvesPreparedAcceptance(session: WorkboardLifecycleSession): boolean {
  return (
    session.hasActiveRun === true ||
    session.status === "done" ||
    session.status === "failed" ||
    session.status === "killed" ||
    session.status === "timeout"
  );
}

type WorkboardLifecycleSessionReader = (
  options: WorkboardLifecycleSessionReadOptions,
) => Promise<WorkboardLifecycleSessionSnapshot>;

export { readWorkboardLifecycleSessions };

type WorkboardLifecycleMatchHandler = (input: {
  cards: readonly WorkboardCard[];
  sessionKey?: string;
}) => Promise<void>;

type WorkboardRunEvent = Parameters<
  Parameters<OpenClawPluginApi["agent"]["events"]["registerAgentEventSubscription"]>[0]["handle"]
>[0];
type WorkboardRunSettledHandler = (event: WorkboardRunEvent) => Promise<void>;

type WorkboardLifecycleService = OpenClawPluginService & {
  stop: () => void;
  onGatewayStart: (abortSignal?: AbortSignal) => void;
  onGatewayStop: () => void;
  onRunSettled: WorkboardRunSettledHandler;
};

function needsWorkboardLifecycleReconciliation(card: WorkboardCard, now: number): boolean {
  if (card.metadata?.archivedAt) {
    return false;
  }
  const claim = card.metadata?.claim;
  const settled = card.status === "review" || card.status === "blocked" || card.status === "done";
  return Boolean(
    (!settled && (card.sessionKey || card.runId || card.execution)) ||
    card.status === "running" ||
    card.execution?.status === "running" ||
    latestRunningAttempt(card) ||
    card.metadata?.automation?.launch?.phase === "prepared" ||
    (claim && (!claim.expiresAt || claim.expiresAt > now)) ||
    card.metadata?.stale,
  );
}

const LIFECYCLE_TARGETS = {
  running: { targetStatus: "running", executionStatus: "running" },
  succeeded: { targetStatus: "review", executionStatus: "review" },
  failed: { targetStatus: "blocked", executionStatus: "blocked" },
  idle: { targetStatus: undefined, executionStatus: "idle" },
  stale: { targetStatus: "running", executionStatus: "running" },
} as const satisfies Record<
  string,
  Pick<WorkboardLifecycleSync, "targetStatus" | "executionStatus">
>;

async function syncWorkboardLifecycleEvent(params: {
  store: WorkboardStore;
  source: { sessionKey?: string; runId?: string };
  observation: WorkboardLifecycleObservation;
  now: number;
  onMatched?: WorkboardLifecycleMatchHandler;
  isCurrent?: () => boolean;
}): Promise<{ cards: readonly WorkboardCard[]; count: number }> {
  const cards = (await params.store.listOverview()).filter(
    (card) => !card.metadata?.archivedAt && workboardCardMatchesLifecycleLink(card, params.source),
  );
  if (params.isCurrent && !params.isCurrent()) {
    return { cards: [], count: 0 };
  }
  const updates = Promise.all(
    cards.map(async (card) => {
      return await params.store.syncLifecycle(card.id, {
        ...LIFECYCLE_TARGETS[params.observation.state],
        sourceUpdatedAt: params.observation.sourceUpdatedAt,
        stale: params.observation.stale,
        now: params.now,
        ...(params.source.sessionKey
          ? {
              association: {
                ...(cardSessionKey(card) ? { expectedSessionKey: cardSessionKey(card) } : {}),
                ...(cardRunId(card) ? { expectedRunId: cardRunId(card) } : {}),
                sessionKey: params.source.sessionKey,
                ...(params.source.runId ? { runId: params.source.runId } : {}),
                acceptedAt: params.observation.sourceUpdatedAt ?? params.now,
              },
            }
          : {}),
      });
    }),
  );
  await Promise.all([
    updates,
    params.onMatched?.({
      cards,
      ...(params.source.sessionKey ? { sessionKey: params.source.sessionKey } : {}),
    }),
  ]);
  return { cards, count: (await updates).filter(Boolean).length };
}

export async function syncWorkboardSubagentEnded(params: {
  store: WorkboardStore;
  runtime?: {
    worktrees: WorkboardWorktreeCleanupRuntime;
    subagent: Pick<OpenClawPluginApi["runtime"]["subagent"], "waitForRun">;
  };
  event: {
    targetSessionKey: string;
    runId?: string;
    endedAt?: number;
    outcome?: "ok" | "error" | "timeout" | "killed" | "reset" | "deleted";
  };
  now?: number;
  onMatched?: WorkboardLifecycleMatchHandler;
}): Promise<number> {
  const now = params.now ?? Date.now();
  const synced = await syncWorkboardLifecycleEvent({
    store: params.store,
    source: { sessionKey: params.event.targetSessionKey, runId: params.event.runId },
    observation: {
      state: params.event.outcome === "ok" ? "succeeded" : "failed",
      sourceUpdatedAt: params.event.endedAt ?? now,
    },
    now,
    ...(params.onMatched ? { onMatched: params.onMatched } : {}),
  });
  if (params.runtime) {
    for (const matched of synced.cards) {
      const card = await params.store.get(matched.id);
      if (card && isWorkboardWorktreeCleanupCandidate(card)) {
        if (params.event.runId) {
          await params.runtime.subagent.waitForRun({ runId: params.event.runId });
        }
        await cleanupWorkboardCardWorktree({
          store: params.store,
          worktrees: params.runtime.worktrees,
          card,
        });
      }
    }
  }
  return synced.count;
}

async function syncWorkboardRunSettled(params: {
  store: WorkboardStore;
  event: WorkboardRunEvent;
  isCurrent?: () => boolean;
  onMatched?: WorkboardLifecycleMatchHandler;
}): Promise<number> {
  const { event } = params;
  const phase = event.data.phase;
  if (
    event.stream !== "lifecycle" ||
    (phase !== "end" && phase !== "error") ||
    event.data.executionSettled !== true ||
    isAgentLifecycleYieldedWaiting(event.data) ||
    !event.sessionKey
  ) {
    return 0;
  }
  const outcome = resolveAgentRunLifecycleTerminalFacts({ phase, data: event.data });
  return (
    await syncWorkboardLifecycleEvent({
      store: params.store,
      source: { sessionKey: event.sessionKey, runId: event.runId },
      observation: {
        state: outcome.status === "ok" ? "succeeded" : "failed",
        sourceUpdatedAt: event.ts,
      },
      now: event.ts,
      onMatched: params.onMatched,
      isCurrent: params.isCurrent,
    })
  ).count;
}

function lifecycleFromSession(
  session: WorkboardLifecycleSession,
  now: number,
): WorkboardLifecycleObservation {
  const sourceUpdatedAt = session.updatedAt;
  if (
    session.status === "running" &&
    session.hasActiveRun === false &&
    sourceUpdatedAt !== undefined &&
    now - sourceUpdatedAt >= WORKBOARD_STALE_SESSION_MS
  ) {
    return {
      state: "stale",
      sourceUpdatedAt,
      stale: {
        detectedAt: now,
        lastSessionUpdatedAt: sourceUpdatedAt,
        reason: "Linked session has not reported recent activity.",
      },
    };
  }
  if (session.hasActiveRun === true || session.status === "running") {
    return { state: "running", sourceUpdatedAt };
  }
  if (
    session.abortedLastRun ||
    session.status === "failed" ||
    session.status === "killed" ||
    session.status === "timeout"
  ) {
    return { state: "failed", sourceUpdatedAt };
  }
  if (session.status === "done") {
    // A yielded turn has an end time, but the paused parent still owes a result.
    const state = session.subagentRunState === "paused" ? "running" : "succeeded";
    return { state, sourceUpdatedAt };
  }
  return { state: "idle", sourceUpdatedAt };
}

export function createWorkboardLifecycleService(params: {
  store: WorkboardStore;
  worktrees?: WorkboardWorktreeCleanupRuntime;
  readSessions: WorkboardLifecycleSessionReader;
  onMatched?: WorkboardLifecycleMatchHandler;
}): WorkboardLifecycleService {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let begin: (() => void) | undefined;
  let removeDrainListener: (() => void) | undefined;
  let cleanupCursor = 0;
  const retries = new Map<
    string,
    { binding: string; delay: number; retryAt: number; warnAt: number }
  >();
  let handleRunSettled: WorkboardRunSettledHandler | undefined;
  const cleanupWorktrees = async (
    cards: readonly WorkboardCard[],
    warn: (message: string) => void,
  ) => {
    if (!params.worktrees) {
      return;
    }
    const now = Date.now();
    const eligible = cards.filter(isWorkboardWorktreeCleanupCandidate);
    const active = new Set(eligible.map((card) => card.id));
    for (const id of retries.keys()) {
      if (!active.has(id)) {
        retries.delete(id);
      }
    }
    // Cooling down must not spend any of the rotating batch's slots.
    const candidates = eligible.filter((card) => {
      const retry = retries.get(card.id);
      if (!retry) {
        return true;
      }
      if (retry.binding !== cleanupBinding(card)) {
        retries.delete(card.id);
        return true;
      }
      return now >= retry.retryAt;
    });
    const start = cleanupCursor % Math.max(candidates.length, 1);
    const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
    const batch = rotated.slice(0, WORKBOARD_WORKTREE_CLEANUP_SWEEP_LIMIT);
    cleanupCursor = candidates.length === 0 ? 0 : (start + batch.length) % candidates.length;
    for (const card of batch) {
      let failure: string | undefined;
      try {
        const outcome = await cleanupWorkboardCardWorktree({
          store: params.store,
          worktrees: params.worktrees,
          card,
        });
        if (outcome !== "retained") {
          retries.delete(card.id);
          continue;
        }
      } catch (error) {
        failure = String(error);
      }
      const previous = retries.get(card.id);
      const delay = Math.min(
        CLEANUP_MAX_DELAY_MS,
        2 * (previous?.delay ?? WORKBOARD_LIFECYCLE_SWEEP_MS),
      );
      const failedAt = Date.now();
      const warnAt = previous?.warnAt ?? 0;
      const log = failure !== undefined && failedAt >= warnAt;
      retries.set(card.id, {
        binding: cleanupBinding(card),
        delay,
        retryAt: failedAt + delay,
        warnAt: log ? failedAt + CLEANUP_MAX_DELAY_MS : warnAt,
      });
      if (log) {
        warn(
          `workboard worktree cleanup failed for card ${card.id} (retry in ${delay / 1000}s): ${failure}`,
        );
      }
    }
  };
  const stop = () => {
    if (workboardLifecycleGatewayState.onRunSettled === handleRunSettled) {
      workboardLifecycleGatewayState.onRunSettled = undefined;
    }
    handleRunSettled = undefined;
    removeDrainListener?.();
    removeDrainListener = undefined;
    generation += 1;
    begin = undefined;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const onGatewayStop = () => {
    workboardLifecycleGatewayState.ready = false;
    workboardLifecycleGatewayState.abortSignal = undefined;
    stop();
  };
  const beginWhenGatewayReady = () => {
    if (!workboardLifecycleGatewayState.ready) {
      return;
    }
    removeDrainListener?.();
    const signal = workboardLifecycleGatewayState.abortSignal;
    if (signal?.aborted) {
      onGatewayStop();
      return;
    }
    signal?.addEventListener("abort", onGatewayStop, { once: true });
    removeDrainListener = () => signal?.removeEventListener("abort", onGatewayStop);
    begin?.();
  };
  return {
    id: "workboard-lifecycle-sync",
    async onRunSettled(event) {
      await workboardLifecycleGatewayState.onRunSettled?.(event);
    },
    start(ctx) {
      const owner = ++generation;
      const readSessions = AsyncResource.bind(params.readSessions);
      let begun = false;
      const onMatched: WorkboardLifecycleMatchHandler = async (input) => {
        if (generation === owner) {
          await params.onMatched?.(input);
        }
      };
      const reconcile = async () => {
        try {
          await params.store.runOperation(async () => {
            let cards = await params.store.listOverview();
            if (generation !== owner) {
              return;
            }
            const cardsByKey = new Map<string, WorkboardCard[]>();
            const now = Date.now();
            await params.store.renewLiveClaims(cards, now);
            const sweep: WorkboardLifecycleSweep = {};
            for (const card of cards.filter((candidate) =>
              needsWorkboardLifecycleReconciliation(candidate, now),
            )) {
              const key = workboardCardSessionLookupKey(card);
              const group = cardsByKey.get(key) ?? [];
              group.push(card);
              cardsByKey.set(key, group);
            }
            for (const [sessionKey, linkedCards] of cardsByKey) {
              try {
                const snapshot = await readSessions({ sessionKey, sweep });
                if (!snapshot.complete) {
                  continue;
                }
                const store = params.store;
                const sessions = snapshot.sessions;
                for (const card of linkedCards) {
                  const lookupKey = workboardCardSessionLookupKey(card);
                  const candidates = lookupKey.startsWith("subagent:workboard-")
                    ? sessions.filter((entry) => entry.key.endsWith(`:${lookupKey}`))
                    : [];
                  const session =
                    sessions.find((entry) => entry.key === lookupKey) ??
                    (candidates.length === 1 ? candidates[0] : undefined);
                  if (!session && candidates.length > 1) {
                    continue;
                  }
                  const launch = card.metadata?.automation?.launch;
                  const preparedAcceptanceAt =
                    launch?.phase === "prepared" &&
                    session &&
                    sessionProvesPreparedAcceptance(session)
                      ? session.hasActiveRun === true
                        ? Math.max(now, launch.preparedAt)
                        : session.updatedAt
                      : undefined;
                  if (
                    launch?.phase === "prepared" &&
                    (preparedAcceptanceAt === undefined || preparedAcceptanceAt < launch.preparedAt)
                  ) {
                    if (isWorkboardCardStarting(store, card.id)) {
                      continue;
                    }
                    await store.failPreparedLaunch(card.id, {
                      expectedLaunch: launch,
                      reason:
                        "Gateway did not accept the prepared Workboard session before restart.",
                      failedAt: now,
                    });
                    continue;
                  }
                  // Fork intent (dangling session link): a still-active card whose linked
                  // session vanished is blocked once after two complete misses. Threaded into
                  // the Upstream inline reconciliation (the fork's whole-function variant is
                  // dropped) and adapted to this file's reader contract: a keyed read that
                  // consulted the Gateway is the `authoritative` confirmation of absence.
                  if (
                    (!session || card.metadata?.automation?.danglingSession) &&
                    (await reconcileDanglingWorkboardSession({
                      store,
                      card,
                      session,
                      complete: snapshot.complete,
                      readSession: (linkedKey) => readSessions({ sessionKey: linkedKey }),
                      now,
                    }))
                  ) {
                    await onMatched({ cards: [card], sessionKey: cardSessionKey(card) });
                  }
                  if (!session) {
                    continue;
                  }
                  // Fork intent (restart tombstone): a session a Gateway restart tombstoned is
                  // detected and recorded; replacing or resetting it stays an operator decision.
                  if (session.restartRecoveryStatus === "tombstoned") {
                    if (
                      await store.blockRestartTombstonedSession(card.id, {
                        expectedSessionKey: cardSessionKey(card),
                        sessionKey: session.key,
                        now,
                      })
                    ) {
                      await onMatched({ cards: [card], sessionKey: session.key });
                    }
                    continue;
                  }
                  const observation = lifecycleFromSession(session, now);
                  if (
                    await store.syncLifecycle(card.id, {
                      ...LIFECYCLE_TARGETS[observation.state],
                      sourceUpdatedAt: observation.sourceUpdatedAt,
                      stale: observation.stale,
                      now,
                      association: {
                        ...(cardSessionKey(card)
                          ? { expectedSessionKey: cardSessionKey(card) }
                          : {}),
                        ...(cardRunId(card) ? { expectedRunId: cardRunId(card) } : {}),
                        sessionKey: session.key,
                        ...(preparedAcceptanceAt === undefined
                          ? {}
                          : { acceptedAt: preparedAcceptanceAt }),
                      },
                    })
                  ) {
                    if (observation.state === "succeeded" || observation.state === "failed") {
                      await onMatched({ cards: [card], sessionKey: session.key });
                    }
                  }
                }
              } catch (error) {
                if (generation === owner) {
                  ctx.logger.warn(`workboard lifecycle sync failed: ${String(error)}`);
                }
              }
            }
            if (cardsByKey.size > 0) {
              cards = await params.store.listOverview();
            }
            if (generation === owner) {
              await cleanupWorktrees(cards, (message) => ctx.logger.warn(message));
            }
          });
        } catch (error) {
          if (generation === owner) {
            ctx.logger.warn(`workboard lifecycle recovery failed: ${String(error)}`);
          }
        } finally {
          if (generation === owner) {
            timer = setTimeout(() => void reconcile(), WORKBOARD_LIFECYCLE_SWEEP_MS);
            timer.unref?.();
          }
        }
      };
      const isCurrent = () =>
        generation === owner && workboardLifecycleGatewayState.onRunSettled === handleRunSettled;
      handleRunSettled = AsyncResource.bind(async (event) => {
        if (!isCurrent()) {
          return;
        }
        await params.store.runOperation(() =>
          syncWorkboardRunSettled({ store: params.store, event, isCurrent, onMatched }),
        );
      });
      workboardLifecycleGatewayState.onRunSettled = handleRunSettled;
      begin = () => {
        if (generation !== owner || begun) {
          return;
        }
        begun = true;
        void reconcile();
      };
      beginWhenGatewayReady();
    },
    stop,
    onGatewayStart(abortSignal) {
      workboardLifecycleGatewayState.ready = true;
      workboardLifecycleGatewayState.abortSignal = abortSignal;
      beginWhenGatewayReady();
    },
    onGatewayStop,
  };
}
