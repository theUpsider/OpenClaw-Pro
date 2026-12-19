import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { resolveAgentModelRefusalFallbackValue } from "../../config/model-input.js";
import type { AgentThinkingLevel } from "../../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveAgentConfig, resolveAgentModelConfigForRuntime } from "../agent-scope-config.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderId } from "../model-ref-shared.js";
import { hasCommittedOutboundDeliveryEvidence } from "./delivery-evidence.js";
import { hasVisibleAgentPayload } from "./message-visibility.js";
import type { EmbeddedAgentRunResult } from "./types.js";

export const PROVIDER_REFUSAL_FALLBACK_CODE = "PROVIDER_REFUSAL_FALLBACK";

export type EmbeddedRefusalFallbackConfig = {
  provider: string;
  model: string;
  profile?: string;
  thinking?: AgentThinkingLevel;
  respectSessionPin: boolean;
};

/** Resolves the opt-in per-agent (or defaults) refusal retry target. */
export function resolveEmbeddedRefusalFallbackConfig(params: {
  cfg: OpenClawConfig | undefined;
  agentId: string;
}): EmbeddedRefusalFallbackConfig | undefined {
  const agentModel = resolveAgentModelConfigForRuntime(
    params.cfg && params.agentId ? resolveAgentConfig(params.cfg, params.agentId) : undefined,
  );
  const entry =
    resolveAgentModelRefusalFallbackValue(agentModel) ??
    resolveAgentModelRefusalFallbackValue(params.cfg?.agents?.defaults?.model);
  if (!entry) {
    return undefined;
  }
  const split = splitTrailingAuthProfile(entry.model);
  const parsed = parseProviderModelRef(split.model);
  if (!parsed) {
    return undefined;
  }
  return {
    provider: normalizeProviderId(parsed.provider),
    model: parsed.model.trim(),
    ...(split.profile ? { profile: split.profile } : {}),
    ...(entry.thinking ? { thinking: entry.thinking } : {}),
    respectSessionPin: entry.respectSessionPin !== false,
  };
}

/** A final, replay-safe refusal may run the configured retry once. */
export function shouldRetryEmbeddedProviderRefusal(params: {
  result: EmbeddedAgentRunResult;
  config: EmbeddedRefusalFallbackConfig;
  modelSelectionLocked?: boolean;
  sessionModelPin?: boolean;
  hasCommittedSideEffect?: boolean;
}): boolean {
  if (params.modelSelectionLocked === true) {
    return false;
  }
  if (params.config.respectSessionPin && params.sessionModelPin === true) {
    return false;
  }
  const refusal = params.result.meta.agentMeta?.providerRefusal;
  if (!refusal || refusal.category === "misalignment") {
    return false;
  }
  return (
    params.result.meta.aborted !== true &&
    params.result.meta.replayInvalid !== true &&
    params.result.meta.yielded !== true &&
    params.result.meta.intentionalTerminalCompletion !== "tool-batch" &&
    params.result.meta.error?.kind !== "hook_block" &&
    params.hasCommittedSideEffect !== true &&
    !hasCommittedOutboundDeliveryEvidence(params.result)
  );
}

export function isEmbeddedRefusalFallbackTargetUsable(result: EmbeddedAgentRunResult): boolean {
  const hasErrorPayload = (result.payloads ?? []).some((payload) => payload.isError === true);
  return (
    result.meta.aborted !== true &&
    result.meta.error === undefined &&
    result.meta.agentMeta?.providerRefusal === undefined &&
    (!hasErrorPayload ||
      hasVisibleAgentPayload(result, {
        includeErrorPayloads: false,
        includeReasoningPayloads: false,
      }))
  );
}

// Preserve a retry's own cancellation, invalid replay, or delivered work evidence.
export function didEmbeddedRefusalFallbackTargetCommitWork(
  result: EmbeddedAgentRunResult,
): boolean {
  return result.meta.replayInvalid === true || hasCommittedOutboundDeliveryEvidence(result);
}
