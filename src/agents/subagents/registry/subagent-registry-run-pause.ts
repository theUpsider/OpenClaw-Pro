import { isDeepStrictEqual } from "node:util";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import {
  matchesSubagentChildSessionOwner,
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import { isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import {
  clearDeliveryState,
  ensureCompletionState,
  isTerminalDiscardedSubagentRun,
  resetRequesterSettleWakeRetry,
} from "./subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { mutateSubagentRuns, SubagentRegistryWriteError } from "./subagent-registry-persistence.js";
import type {
  RequesterSettleWakeState,
  SubagentCompletionRequest,
  SubagentRunRecord,
} from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  compareSubagentRunGeneration,
  isSameSubagentRunOwner,
  latestSubagentRun,
} from "./subagent-run-generation.js";
import { isYieldedSubagentRun } from "./subagent-run-liveness.js";
import { shouldSuppressSubagentSessionEffects } from "./subagent-session-effects-policy.js";

const COLLECTOR_YIELD_ERROR =
  "Collector yielded under a build that predates the admission gate, so it has no recorded collectorCompletion and nothing can continue it. Rerun the collector and have it end its turn normally instead of calling sessions_yield.";

type YieldedRunContinuation =
  | { state: "continuable" }
  | { state: "answered" }
  | { state: "unreachable"; error: string };

export function hasRequesterFollowupForMessageWait(
  entry: SubagentRunRecord,
  childSessionRuns: Iterable<SubagentRunRecord>,
): boolean {
  if (!entry.waitForMessage || !isSubagentPausedByYield(entry)) {
    return false;
  }
  const childAgentId = resolveSubagentChildAgentId(entry);
  for (const candidate of childSessionRuns) {
    if (
      matchesSubagentChildSessionOwner(candidate, entry.childSessionKey, childAgentId) &&
      candidate.expectsCompletionMessage === true &&
      candidate.requesterSessionKey === entry.requesterSessionKey &&
      candidate.requesterAgentId === entry.requesterAgentId &&
      compareSubagentRunGeneration(candidate, entry) > 0
    ) {
      return true;
    }
  }
  return false;
}

export function resolveYieldedRunContinuation(
  entry: SubagentRunRecord,
  requesterEnded = false,
  answeredByRequesterFollowup = false,
): YieldedRunContinuation {
  if (entry.waitForMessage && answeredByRequesterFollowup) {
    return { state: "answered" };
  }
  if (entry.waitForMessage && requesterEnded) {
    return {
      state: "unreachable",
      error:
        "Requester finished or was released while this subagent waited for a continuation message.",
    };
  }
  return entry.collect === true && entry.collectorCompletion === undefined
    ? { state: "unreachable", error: COLLECTOR_YIELD_ERROR }
    : { state: "continuable" };
}

export function isCompletionHeldByYield(
  entry: SubagentRunRecord,
  request: Pick<SubagentCompletionRequest, "reason" | "settleYielded">,
): boolean {
  return request.settleYielded === true
    ? !isYieldedSubagentRun(entry)
    : isSubagentPausedByYield(entry) && request.reason !== SUBAGENT_ENDED_REASON_KILLED;
}

type SubagentYieldClaim =
  | "nothing-pending"
  | "task-children-pending"
  | "pending-work"
  | { messageWaitRegistered: boolean; rollback?: () => Promise<void> };

const CLAIMED_WAKE_FIELDS = [
  "pauseNotice",
  "status",
  "attemptCount",
  "privateInput",
  "nextAttemptAt",
  "lastError",
  "batchRunIds",
] as const satisfies readonly (keyof RequesterSettleWakeState)[];

function restoreRequesterSettleWakeAfterClaim(
  current: RequesterSettleWakeState,
  claimed: RequesterSettleWakeState,
  previous: RequesterSettleWakeState | undefined,
): RequesterSettleWakeState | undefined {
  if (!previous) {
    if (isDeepStrictEqual(current, claimed)) {
      return undefined;
    }
    const preserved: RequesterSettleWakeState = { ...current };
    if (isDeepStrictEqual(current.pauseNotice, claimed.pauseNotice)) {
      delete preserved.pauseNotice;
    }
    return preserved;
  }
  const restored: Partial<RequesterSettleWakeState> = { ...current };
  for (const field of CLAIMED_WAKE_FIELDS) {
    if (!isDeepStrictEqual(current[field], claimed[field])) {
      continue;
    }
    if (Object.hasOwn(previous, field)) {
      Reflect.set(restored, field, structuredClone(previous[field]));
    } else {
      Reflect.deleteProperty(restored, field);
    }
  }
  return {
    ...restored,
    status: restored.status ?? previous.status,
    attemptCount: restored.attemptCount ?? previous.attemptCount,
  };
}

export async function claimSubagentYieldInRuns(params: {
  runId: string;
  sessionKey: string;
  agentId: string;
  waitForMessage: boolean;
  acknowledgment?: string;
  hasPendingWork: () => boolean;
  hasArmedEarlierChildren: () => boolean;
  runs: Map<string, SubagentRunRecord>;
  context: OpenClawStateWorkerContext;
  assertCurrent: () => void;
}): Promise<SubagentYieldClaim> {
  const expected = params.runs.get(params.runId);
  const isEligible = (entry: SubagentRunRecord | undefined): entry is SubagentRunRecord =>
    Boolean(
      entry &&
      isSameSubagentRunOwner(entry, expected) &&
      matchesSubagentChildSessionOwner(entry, params.sessionKey, params.agentId) &&
      !entry.collect &&
      entry.execution.status === "running" &&
      !isSubagentCompletionCancelled(entry) &&
      isSameSubagentRunOwner(
        entry,
        latestSubagentRun(
          params.runs.values(),
          (candidate) =>
            matchesSubagentChildSessionOwner(candidate, params.sessionKey, params.agentId) &&
            (candidate.taskRunId ?? candidate.runId) === (entry.taskRunId ?? entry.runId),
        ),
      ),
    );
  params.assertCurrent();
  if (!isEligible(expected)) {
    return "nothing-pending";
  }
  if (params.hasPendingWork()) {
    return "pending-work";
  }
  if (!params.waitForMessage) {
    return expected.expectsCompletionMessage === true && params.hasArmedEarlierChildren()
      ? "task-children-pending"
      : "nothing-pending";
  }
  const assertCurrent = () => {
    params.assertCurrent();
    if (!isEligible(params.runs.get(params.runId))) {
      throw new Error("Subagent yield lost its current native task");
    }
    if (params.hasPendingWork()) {
      throw new Error("Subagent yield has uncollected background work");
    }
  };
  let published = false;
  let rollback: (() => Promise<void>) | undefined = undefined;
  const claim = await mutateSubagentRuns(
    [params.runId],
    (rows) => {
      const entry = rows.get(params.runId);
      if (!entry) {
        throw new Error("Subagent yield lost its current native task");
      }
      const messageWaitRegistered = entry.expectsCompletionMessage === true;
      if (entry.waitForMessage) {
        return { value: { messageWaitRegistered } };
      }
      const previousRequesterSettleWake = entry.requesterSettleWake
        ? structuredClone(entry.requesterSettleWake)
        : undefined;
      const pauseNoticeAdded = messageWaitRegistered && !entry.requesterSettleWake?.pauseNotice;
      const next = { ...entry, waitForMessage: true as const };
      let claimedRequesterSettleWake: RequesterSettleWakeState | undefined;
      if (pauseNoticeAdded) {
        claimedRequesterSettleWake = {
          ...resetRequesterSettleWakeRetry(entry.requesterSettleWake),
          batchRunIds: entry.requesterSettleWake?.batchRunIds ?? [entry.runId],
          pauseNotice: {
            acknowledgment: Buffer.from(
              truncateUtf16Safe(
                params.acknowledgment?.trim() || "Paused awaiting continuation.",
                12_000,
              ),
              "utf16le",
            ).toString("utf16le"),
          },
        };
        next.requesterSettleWake = claimedRequesterSettleWake;
      }
      rollback = async () => {
        await mutateSubagentRuns(
          [params.runId],
          (currentRows) => {
            const current = currentRows.get(params.runId);
            if (
              !current?.waitForMessage ||
              !expected ||
              !isSameSubagentRunOwner(current, expected)
            ) {
              return { value: undefined };
            }
            const restored: SubagentRunRecord = { ...current };
            delete restored.waitForMessage;
            if (pauseNoticeAdded && claimedRequesterSettleWake && current.requesterSettleWake) {
              const restoredWake = restoreRequesterSettleWakeAfterClaim(
                current.requesterSettleWake,
                claimedRequesterSettleWake,
                previousRequesterSettleWake,
              );
              if (restoredWake) {
                restored.requesterSettleWake = restoredWake;
              } else {
                delete restored.requesterSettleWake;
              }
            }
            if (isDeepStrictEqual(restored, current)) {
              return { value: undefined };
            }
            return {
              value: undefined,
              postimages: new Map([[current.runId, restored]]),
            };
          },
          {
            runs: params.runs,
            context: params.context,
            assertCurrent: params.assertCurrent,
          },
        );
      };
      return { value: { messageWaitRegistered }, postimages: new Map([[entry.runId, next]]) };
    },
    {
      runs: params.runs,
      context: params.context,
      assertCurrent,
      onPublished: () => {
        published = true;
      },
    },
  );
  try {
    assertCurrent();
  } catch (error) {
    throw new SubagentRegistryWriteError(
      published ? "committed" : "not-committed",
      error,
      published ? "published" : undefined,
    );
  }
  return rollback ? { ...claim, rollback } : claim;
}

export function markSubagentRunPausedAfterYield(params: {
  entry: SubagentRunRecord;
  startedAt?: number;
  endedAt?: number;
}): boolean {
  const { entry } = params;
  if (
    (shouldSuppressSubagentSessionEffects(entry) &&
      (resolveSubagentChildAuthority(entry).status !== "legacy-unverified" ||
        (entry.execution.status === "terminal" && !isSubagentPausedByYield(entry)))) ||
    isTerminalDiscardedSubagentRun(entry) ||
    entry.endedReason === SUBAGENT_ENDED_REASON_KILLED ||
    entry.suppressAnnounceReason === "killed" ||
    (entry.cleanup === "delete" && Number.isFinite(entry.deleteCleanupDispatchedAt))
  ) {
    return false;
  }
  let mutated = false;
  if (typeof params.startedAt === "number" && entry.execution.startedAt !== params.startedAt) {
    entry.execution = { ...entry.execution, startedAt: params.startedAt };
    if (typeof entry.sessionStartedAt !== "number") {
      entry.sessionStartedAt = params.startedAt;
    }
    mutated = true;
  }
  const endedAt = typeof params.endedAt === "number" ? params.endedAt : Date.now();
  if (
    entry.execution.status !== "terminal" ||
    entry.execution.endedAt !== endedAt ||
    entry.execution.outcome !== undefined
  ) {
    entry.execution = { ...entry.execution, status: "terminal", endedAt };
    delete entry.execution.outcome;
    mutated = true;
  }
  if (!isSubagentPausedByYield(entry)) {
    entry.pauseReason = "sessions_yield";
    mutated = true;
  }
  if (entry.archiveAtMs !== undefined) {
    delete entry.archiveAtMs;
    mutated = true;
  }
  for (const key of ["endedReason", "cleanupCompletedAt"] as const) {
    if (entry[key] !== undefined) {
      entry[key] = undefined;
      mutated = true;
    }
  }
  if (entry.cleanupHandled === true) {
    entry.cleanupHandled = false;
    mutated = true;
  }
  if (entry.delivery !== undefined) {
    clearDeliveryState(entry);
    mutated = true;
  }
  const completion = ensureCompletionState(entry);
  if (completion.resultText !== undefined) {
    completion.resultText = undefined;
    completion.capturedAt = undefined;
    completion.terminalReply = undefined;
    mutated = true;
  }
  return mutated;
}
