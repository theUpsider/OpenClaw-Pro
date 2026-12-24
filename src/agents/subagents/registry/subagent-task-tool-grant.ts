/** Restores a task's plugin tool grant on turns that continue it (wake after yield, restart). */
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
  if (
    !run?.pluginToolGrant ||
    run.execution.startedByPluginId !== run.pluginToolGrant.pluginId ||
    (hasSubagentRunEnded(run) && !isSubagentPausedByYield(run)) ||
    !params.sessionId ||
    run.childSessionIdentity?.sessionId !== params.sessionId
  ) {
    return params;
  }
  return { ...params, runtimePluginToolGrant: run.pluginToolGrant };
}
