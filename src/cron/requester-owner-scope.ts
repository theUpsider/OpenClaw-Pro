import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeAgentId } from "../routing/session-key.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { tryResolveCronJobEffectiveAgentId } from "./agent-id.js";
import type { CronJobCreate, CronStoredJob } from "./types.js";

/**
 * The requester conversation of an automation must belong to the agent it runs as: a run resolves
 * that session inside the job's own session store, so a foreign conversation is refused by
 * admission on the first run ("SQLite session store path belongs to agent B; requested agent A.").
 *
 * The predicate lives beside the store mutation, not beside the Gateway handler, so every writer
 * of a job -- `cron.add`/`cron.update`, the plugin cron API and the Template gateway -- enforces
 * the same rule without importing the Gateway, and so a declaration convergence is checked on the
 * definition that is actually stored.
 */

export type CronRequesterOwnerScope = Pick<CronJobCreate, "owner" | "agentId" | "sessionKey"> &
  Partial<Pick<CronStoredJob, "scheduledToolPolicy">>;

export type CronRequesterOwnerScopeMismatch = {
  requesterAgentId: string;
  effectiveAgentId: string;
};

/** The agents that disagree, or undefined when the requester conversation is consistent. */
export function cronRequesterOwnerScopeMismatch(
  input: CronRequesterOwnerScope,
): CronRequesterOwnerScopeMismatch | undefined {
  const ownerSessionKey = normalizeOptionalString(input.owner?.sessionKey);
  const policySessionKey =
    input.scheduledToolPolicy?.mode === "account"
      ? input.scheduledToolPolicy.ownerSessionKey
      : undefined;
  const requesterSessionKey = ownerSessionKey ?? policySessionKey;
  if (!requesterSessionKey) {
    return undefined;
  }
  const requesterAgentId = parseAgentSessionKey(requesterSessionKey)?.agentId;
  // Only an explicit execution agent can disagree with the requester conversation; a job that
  // inherits the configured default keeps its owner and is left alone.
  const effectiveAgentId = tryResolveCronJobEffectiveAgentId(input, undefined);
  if (!requesterAgentId || !effectiveAgentId) {
    return undefined;
  }
  const requester = normalizeAgentId(requesterAgentId);
  const effective = normalizeAgentId(effectiveAgentId);
  if (requester === effective) {
    return undefined;
  }
  return { requesterAgentId: requester, effectiveAgentId: effective };
}

/** Refuses a requester conversation the job's own agent could never resolve. */
export function assertCronRequesterOwnerMatchesAgent(input: CronRequesterOwnerScope): void {
  const mismatch = cronRequesterOwnerScopeMismatch(input);
  if (!mismatch) {
    return;
  }
  throw new TypeError(
    `This automation is owned by agent ${mismatch.requesterAgentId}'s conversation but runs as agent ${mismatch.effectiveAgentId}; ` +
      `a session store is per agent, so its first run would be refused. Create it in agent ${mismatch.effectiveAgentId}'s ` +
      `conversation, or let agent ${mismatch.requesterAgentId} own the automation it runs as.`,
  );
}
