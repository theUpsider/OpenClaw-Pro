import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { STALLED_TURN_GUIDANCE } from "../../../auto-reply/reply/stalled-turn-recovery.js";
import { getRuntimeConfig } from "../../../config/config.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import {
  getAgentEventLifecycleGeneration,
  isAgentEventLifecycleGenerationCurrent,
} from "../../../infra/agent-events.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { formatSystemTurnPrompt } from "../../../sessions/system-turn-prompt.js";
import { buildAnnounceIdempotencyKey } from "../../announce-idempotency.js";
import {
  resolveSubagentAnnounceTimeoutMs,
  SourceOwnerChangedError,
} from "../announce/subagent-announce-delivery-retry.js";
import {
  hasUsableSessionEntry,
  loadSessionEntryByKey,
} from "../announce/subagent-announce-delivery.runtime.js";
import { callSubagentLifecycleGateway } from "../announce/subagent-announce.runtime.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type ReplaceSubagentRunAfterSteer = (params: {
  previousRunId: string;
  nextRunId: string;
  expected?: SubagentRunRecord;
  allowEndedSource?: boolean;
  preserveRequesterSettleWake?: boolean;
  task?: string;
  lifecycleGeneration?: string;
  gatewayContextResolver?: GatewayContextResolver;
  assertCurrent?: () => void;
}) => Promise<boolean>;

const activeSemanticStallResumes = new Set<string>();

/** Holds cleanup and announcement while this row's one-shot continuation starts. */
export function isSemanticStallResumeInFlight(runId: string): boolean {
  return activeSemanticStallResumes.has(runId);
}

export async function resumeSemanticStalledSubagentRun(params: {
  entry: SubagentRunRecord;
  replaceSubagentRunAfterSteer: ReplaceSubagentRunAfterSteer;
  isCurrent: () => boolean;
}): Promise<boolean> {
  const { entry } = params;
  if (activeSemanticStallResumes.has(entry.runId)) {
    return false;
  }
  activeSemanticStallResumes.add(entry.runId);
  try {
    if (!params.isCurrent()) {
      return false;
    }
    const childEntry = await loadSessionEntryByKey(entry.childSessionKey, entry.childAgentId);
    if (!hasUsableSessionEntry(childEntry) || !params.isCurrent()) {
      return false;
    }
    const timeoutMs = resolveSubagentAnnounceTimeoutMs(getRuntimeConfig());
    const message = formatSystemTurnPrompt(STALLED_TURN_GUIDANCE);
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const gatewayContextResolver = getGatewayContextResolver(entry);
    let runId = "";
    try {
      const response = await dispatchGatewayMethodInProcess<{ runId?: string }>(
        "agent",
        {
          sessionKey: entry.childSessionKey,
          message,
          deliver: false,
          timeout: entry.runTimeoutSeconds ?? 0,
          suppressPromptPersistence: true,
          inputProvenance: { kind: "internal_system", sourceTool: "stalled-turn-recovery" },
          idempotencyKey: buildAnnounceIdempotencyKey(`stalled-resume:${entry.runId}`),
        },
        {
          cancelOnDeadline: true,
          operatorRoleActor: { kind: "system" },
          timeoutMs,
          ...(gatewayContextResolver ? { resolveGatewayContext: gatewayContextResolver } : {}),
          prepareDispatchCurrent: async () => {
            if (!params.isCurrent()) {
              throw new SourceOwnerChangedError();
            }
          },
        },
      );
      runId = normalizeOptionalString(response?.runId) ?? "";
    } catch (error) {
      subagentRegistryLog.warn("semantic stall continuation dispatch failed", {
        runId: entry.runId,
        childSessionKey: entry.childSessionKey,
        error,
      });
      return false;
    }
    if (!runId) {
      return false;
    }
    const terminateUnowned = async () => {
      // Loaded on use: a static import closes a cycle back into the registry.
      const { terminateAcceptedCollectorRun } = await import("../spawn/subagent-spawn-cleanup.js");
      await terminateAcceptedCollectorRun({
        childSessionKey: entry.childSessionKey,
        gatewayRunId: runId,
        expectedSessionId: normalizeOptionalString(childEntry.sessionId),
        expectedLifecycleRevision: normalizeOptionalString(childEntry.lifecycleRevision),
        timeoutMs,
        callGateway: callSubagentLifecycleGateway,
      });
    };
    if (!params.isCurrent() || !isAgentEventLifecycleGenerationCurrent(lifecycleGeneration)) {
      await terminateUnowned().catch(() => {});
      return false;
    }
    let replaced = false;
    try {
      replaced = await params.replaceSubagentRunAfterSteer({
        previousRunId: entry.runId,
        nextRunId: runId,
        expected: entry,
        allowEndedSource: true,
        preserveRequesterSettleWake: true,
        task: message,
        lifecycleGeneration,
        ...(gatewayContextResolver ? { gatewayContextResolver } : {}),
        assertCurrent: () => {
          if (!params.isCurrent()) {
            throw new Error("Subagent semantic stall continuation lost its original run");
          }
        },
      });
    } catch (error) {
      subagentRegistryLog.warn("semantic stall continuation replacement failed", {
        runId: entry.runId,
        nextRunId: runId,
        error,
      });
    }
    if (!replaced) {
      await terminateUnowned().catch(() => {});
    }
    return replaced;
  } finally {
    activeSemanticStallResumes.delete(entry.runId);
  }
}
