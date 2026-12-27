import type { ScheduledToolTargets } from "../cron/execution-context-registry.js";
import { captureExecRequestOwners } from "../infra/exec-request-context.js";
import { claimSteeredUserInputAcknowledgmentGate } from "../sessions/reply-operation-steered-input.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import {
  isCronRunSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
} from "../sessions/session-key-utils.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import {
  listRunningSessions,
  listUnclaimedExecExits,
  retireExecExitWakes,
  retireExecYieldWake,
} from "./bash-process-registry.js";
import { resolveProcessToolScopeKey } from "./bash-process-scope.js";
import { awaitExecsForYield, listYieldAwaitableExecs } from "./bash-tools.exec-notify.js";
import { bindRequesterYieldCronAuthority } from "./cron-creator-authority-context.js";
import { DEFAULT_CONTEXT_TOKENS } from "./defaults.js";
import type {
  SessionsYieldClaimResult,
  SessionsYieldClaimRollback,
  SessionsYieldIntent,
  SessionsYieldRuntimeClaim,
} from "./tools/sessions-yield-tool.js";

const SWARM_COLLECTOR_YIELD_UNSUPPORTED_ERROR =
  "Collector runs cannot use sessions_yield because their results are collected explicitly instead of announced. Finish this turn so the collected result is recorded for whoever waits on this run.";

export function isSchedulerOwnedRequesterYield(params: {
  requesterSessionKey?: string;
  scheduledToolTargets?: Pick<ScheduledToolTargets, "placement">;
}): boolean {
  return (
    isCronSessionKey(params.requesterSessionKey) ||
    params.scheduledToolTargets?.placement !== undefined
  );
}

export function createRequesterAcknowledgmentGate(params: {
  requesterSessionKey?: string;
  requesterTurnRunId?: string;
  swarmCollector?: boolean;
  scheduledToolTargets?: Pick<ScheduledToolTargets, "placement">;
}): (() => ReturnType<typeof claimSteeredUserInputAcknowledgmentGate>) | undefined {
  const runId = params.requesterTurnRunId;
  if (
    !runId ||
    params.swarmCollector === true ||
    isSubagentSessionKey(params.requesterSessionKey) ||
    isSchedulerOwnedRequesterYield(params)
  ) {
    return undefined;
  }
  return () =>
    claimSteeredUserInputAcknowledgmentGate(findSessionControllerOperationByRunId(runId));
}

type YieldCompletionClaim = (
  intent?: SessionsYieldIntent,
) => SessionsYieldClaimResult | Promise<SessionsYieldClaimResult>;

export function createRequesterYieldCallback(params: {
  requesterSessionKey?: string;
  requesterAgentId: string;
  requesterTurnRunId?: string;
  sessionId?: string;
  processScopeKey?: string;
  swarmCollector?: boolean;
  oneShotCliRun?: boolean;
  abortSignal?: AbortSignal;
  modelContextWindowTokens?: number;
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
  scheduledToolTargets?: Pick<ScheduledToolTargets, "placement">;
  claimYieldCompletion?: () => SessionsYieldRuntimeClaim | Promise<SessionsYieldRuntimeClaim>;
}): YieldCompletionClaim | undefined {
  const participationCeiling = params.pluginExecutionAuthority?.participationCeiling;
  if (params.swarmCollector === true) {
    return () => ({ error: SWARM_COLLECTOR_YIELD_UNSUPPORTED_ERROR });
  }
  const requesterSessionKey = params.requesterSessionKey?.trim() || undefined;
  const requesterChat = requesterSessionKey
    ? { agentId: params.requesterAgentId, sessionKey: requesterSessionKey }
    : undefined;
  const runId = params.requesterTurnRunId;
  const runRollbacks = async (rollbacks: readonly SessionsYieldClaimRollback[]) => {
    const failures: unknown[] = [];
    for (const release of rollbacks.toReversed()) {
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Yield claim rollback failed", { cause: failures[0] });
    }
  };
  const rollbackAfterFailure = async (
    rollbacks: SessionsYieldClaimRollback[],
    primary: unknown,
  ): Promise<never> => {
    const pending = rollbacks.splice(0);
    let rollbackFailed = false;
    let rollbackError: unknown;
    try {
      await runRollbacks(pending);
    } catch (error) {
      rollbackFailed = true;
      rollbackError = error;
    }
    if (rollbackFailed) {
      const errors =
        rollbackError instanceof AggregateError ? rollbackError.errors : [rollbackError];
      throw new AggregateError([primary, ...errors], "Yield claim rollback failed", {
        cause: primary,
      });
    }
    throw primary;
  };
  const runOwnedRollbacks = async (rollbacks: SessionsYieldClaimRollback[]) => {
    const pending = rollbacks.splice(0);
    await runRollbacks(pending);
  };
  const withRollback = (
    result: SessionsYieldClaimResult,
    rollbacks: readonly SessionsYieldClaimRollback[],
  ): SessionsYieldClaimResult => {
    if (rollbacks.length === 0) {
      return result;
    }
    const pending = [...rollbacks];
    const rollback = async () => {
      await runRollbacks(pending);
    };
    if (typeof result === "object" && result !== null) {
      return { ...result, rollback };
    }
    return result ? { claimed: true, rollback } : result;
  };
  const listChildren = async (key: string, excludeRequesterTurnRunId?: string) => {
    const { listUnsettledRequesterChildren } =
      await import("./subagents/registry/subagent-registry.js");
    return listUnsettledRequesterChildren({
      requesterSessionKey: key,
      requesterAgentId: params.requesterAgentId,
      excludeRequesterTurnRunId,
    });
  };
  if (!participationCeiling && isSchedulerOwnedRequesterYield(params)) {
    return async () => {
      const rollbacks: SessionsYieldClaimRollback[] = [];
      try {
        const execs = listYieldAwaitableExecs(requesterChat);
        if (execs.length > 0) {
          await awaitExecsForYield(execs);
          rollbacks.push(async () => {
            await Promise.all(retireExecExitWakes(execs));
          });
          return withRollback(
            isCronRunSessionKey(requesterSessionKey)
              ? { resumesInPlace: true }
              : { execWakeArmed: true },
            rollbacks,
          );
        }
        const claim = await params.claimYieldCompletion?.();
        if (typeof claim === "object" && claim.rollback) {
          rollbacks.push(claim.rollback);
        }
        const claimed =
          claim === true ||
          (claim && claim.pendingChildren.length > 0) ||
          !requesterSessionKey ||
          (await listChildren(requesterSessionKey)).length > 0;
        if (!claimed) {
          await runOwnedRollbacks(rollbacks);
          return false;
        }
        return withRollback({ schedulerOwned: true }, rollbacks);
      } catch (error) {
        return await rollbackAfterFailure(rollbacks, error);
      }
    };
  }
  if (!params.claimYieldCompletion && !requesterSessionKey) {
    return undefined;
  }
  const wakeOwners = captureExecRequestOwners({ runId, sessionId: params.sessionId });
  const withCronAuthority = bindRequesterYieldCronAuthority(params.requesterTurnRunId);
  const processScopeKey = resolveProcessToolScopeKey({
    scopeKey: params.processScopeKey,
    sessionKey: params.requesterSessionKey,
    agentId: params.requesterAgentId,
  });
  const claimCompletion: YieldCompletionClaim = async (intent) => {
    const rollbacks: SessionsYieldClaimRollback[] = [];
    try {
      if (params.oneShotCliRun && processScopeKey) {
        const jobs = await import("./embedded-agent-runner/run/attempt-run-jobs.js");
        const sent: string[] = [];
        const acknowledge = await jobs.deliverRunJobResults({
          scopeKey: processScopeKey,
          signal: params.abortSignal ?? new AbortController().signal,
          watchdogAttempt: undefined,
          contextWindowTokens: () => params.modelContextWindowTokens ?? DEFAULT_CONTEXT_TOKENS,
          context: { ...requesterChat, sessionId: params.sessionId, runId },
          send: async ({ content }) => void sent.push(content),
        });
        if (acknowledge) {
          return { exitedExecs: [{ text: sent.join("\n"), details: {}, acknowledge }] };
        }
      }
      const runtimeClaim = participationCeiling
        ? false
        : ((await params.claimYieldCompletion?.()) ?? false);
      if (typeof runtimeClaim === "object" && runtimeClaim.rollback) {
        rollbacks.push(runtimeClaim.rollback);
      }
      let completionClaimed = runtimeClaim === true;
      let pendingWork = false;
      if (requesterChat && runId) {
        const { markRequesterTurnYielded, clearRequesterTurnYielded, claimSubagentYield } =
          await import("./subagents/registry/subagent-registry.js");
        const markedRunIds: string[] = [];
        const markYielded = () =>
          markRequesterTurnYielded({
            requesterSessionKey: requesterChat.sessionKey,
            requesterAgentId: requesterChat.agentId,
            requesterTurnRunId: runId,
            onOwnedMutations: (ownedRunIds) => {
              markedRunIds.push(...ownedRunIds);
            },
          });
        let marked: number;
        try {
          marked = await (withCronAuthority ? withCronAuthority(markYielded) : markYielded());
        } finally {
          if (markedRunIds.length > 0) {
            const ownedRunIds = [...markedRunIds];
            rollbacks.push(async () => {
              await clearRequesterTurnYielded({
                requesterSessionKey: requesterChat.sessionKey,
                requesterAgentId: requesterChat.agentId,
                requesterTurnRunId: runId,
                runIds: ownedRunIds,
              });
            });
          }
        }
        completionClaimed ||= marked > 0;
        if (participationCeiling) {
          if (!completionClaimed) {
            await runOwnedRollbacks(rollbacks);
            return false;
          }
          return withRollback(true, rollbacks);
        }
        const claim = await claimSubagentYield({
          runId,
          ...requesterChat,
          waitForMessage: intent?.waitFor === "message" && !completionClaimed,
          acknowledgment: intent?.acknowledgment,
          hasPendingWork: () =>
            !completionClaimed &&
            (listRunningSessions().some((session) => session.scopeKey === processScopeKey) ||
              listUnclaimedExecExits(requesterChat, processScopeKey).length > 0),
        });
        if (typeof claim === "object") {
          if (claim.rollback) {
            rollbacks.push(claim.rollback);
          }
          return withRollback(claim, rollbacks);
        }
        pendingWork = claim === "pending-work";
        completionClaimed ||= claim === "task-children-pending";
      } else if (participationCeiling) {
        return false;
      }
      // A probe may finish while the native task claim is pending. Check its result
      // before arming a still-running sibling, with no await between those decisions.
      if (pendingWork && requesterChat) {
        const exited = listUnclaimedExecExits(requesterChat, processScopeKey);
        if (exited.length > 0) {
          const { collectFinishedProcess } = await import("./bash-tools.process.js");
          return withRollback(
            {
              exitedExecs: exited.map((session) => collectFinishedProcess(session, requesterChat)),
            },
            rollbacks,
          );
        }
      }
      const execs = listYieldAwaitableExecs(requesterChat);
      if (execs.length > 0) {
        await awaitExecsForYield(execs, runId, wakeOwners);
        rollbacks.push(async () => {
          await Promise.all(
            runId && requesterChat
              ? retireExecYieldWake(runId, requesterChat.sessionKey, requesterChat.agentId)
              : retireExecExitWakes(execs),
          );
        });
        return withRollback({ execWakeArmed: true }, rollbacks);
      }
      if (completionClaimed) {
        return withRollback(true, rollbacks);
      }
      if (pendingWork) {
        return withRollback(
          {
            error:
              "Background exec is still running in this subagent session, and its exit cannot resume this run. Use process to poll and collect it before yielding.",
          },
          rollbacks,
        );
      }
      const pendingChildren =
        typeof runtimeClaim === "object" ? [...runtimeClaim.pendingChildren] : [];
      if (requesterSessionKey) {
        pendingChildren.push(...(await listChildren(requesterSessionKey, runId)));
      }
      if (pendingChildren.length > 0) {
        return withRollback({ pendingChildren }, rollbacks);
      }
      await runOwnedRollbacks(rollbacks);
      return false;
    } catch (error) {
      return await rollbackAfterFailure(rollbacks, error);
    }
  };
  return async (intent) => {
    const result = await claimCompletion(intent);
    if (
      requesterSessionKey &&
      (result === true ||
        (typeof result === "object" &&
          ("pendingChildren" in result || "execWakeArmed" in result || "claimed" in result)))
    ) {
      void import("./subagents/registry/subagent-registry-typing.js")
        .then(({ startRequesterWaitTypingSafely }) =>
          startRequesterWaitTypingSafely({
            requesterSessionKey,
            requesterAgentId: params.requesterAgentId,
          }),
        )
        .catch(() => {});
    }
    return result;
  };
}
