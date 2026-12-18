import { isCronSessionKey } from "../sessions/session-key-utils.js";
import type { AdmittedRunContext } from "./admitted-run-context.js";

export type GoalWaitInvocation = "conversation" | "cron" | "subagent" | "unclassified";

export type GoalWaitInvocationFacts = {
  trigger?: string | undefined;
  spawnedBy?: string | null | undefined;
  admissionSource?: AdmittedRunContext["admissionSource"];
  sessionKey?: string | undefined;
};

export function classifyGoalWaitInvocation(facts: GoalWaitInvocationFacts): GoalWaitInvocation {
  if (facts.spawnedBy) {
    return "subagent";
  }
  if (facts.trigger === "user" || facts.trigger === "event") {
    return "conversation";
  }
  if (facts.trigger !== "cron" || !facts.admissionSource || !facts.sessionKey) {
    return "unclassified";
  }
  return isCronSessionKey(facts.sessionKey) ? "cron" : "conversation";
}

export function isGoalWaitInvocationEligible(invocation: GoalWaitInvocation | undefined): boolean {
  return invocation === "conversation";
}
