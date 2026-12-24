/** Restores a task's plugin tool grant on turns that continue it (wake after yield, restart). */
import { isSameSessionOccurrence } from "../../../config/sessions/session-archive-undo.js";
import type { RuntimePluginToolGrant } from "../../../plugins/runtime/tool-grant.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "./subagent-registry-read.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { hasSubagentRunEnded } from "./subagent-run-liveness.js";

export function withSubagentTaskToolGrant<
  T extends {
    sessionKey?: string;
    sessionId?: string;
    agentId?: string;
    runtimePluginToolGrant?: RuntimePluginToolGrant;
  },
>(params: T): T {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || params.runtimePluginToolGrant) {
    return params;
  }
  const run = getLatestLiveSubagentRunByChildSessionKey(sessionKey, undefined, params.agentId);
  // Only an unfinished task continues, and a reset session is a different conversation.
  // A turn carries no lifecycle revision, so the recorded one stands for it.
  const recorded = run?.childSessionIdentity;
  const sameSession =
    recorded &&
    params.sessionId &&
    isSameSessionOccurrence(recorded, {
      sessionId: params.sessionId,
      lifecycleRevision: recorded.lifecycleRevision,
    });
  if (
    !run?.pluginToolGrant ||
    run.execution.startedByPluginId !== run.pluginToolGrant.pluginId ||
    (hasSubagentRunEnded(run) && !isSubagentPausedByYield(run)) ||
    !sameSession
  ) {
    return params;
  }
  return { ...params, runtimePluginToolGrant: run.pluginToolGrant };
}
