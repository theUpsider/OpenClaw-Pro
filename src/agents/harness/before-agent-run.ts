import { resolveBlockMessage } from "../../plugins/hook-decision-types.js";
import { unwrapHookFailureClosedError } from "../../plugins/hook-failure-policy.js";
import type { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type {
  PluginHookAgentContext,
  PluginHookBeforeAgentRunEvent,
} from "../../plugins/hook-types.js";
import { AgentHarnessPreflightError } from "./errors.js";

type HookRunner = Pick<
  NonNullable<ReturnType<typeof getGlobalHookRunner>>,
  "hasHooks" | "runBeforeAgentRun"
>;
type AgentRunBlock = { blockedBy: string; message: string };

export async function runBeforeAgentRunGate(
  runner: HookRunner | null | undefined,
  event: PluginHookBeforeAgentRunEvent,
  context: PluginHookAgentContext,
): Promise<AgentRunBlock | undefined> {
  if (!runner?.hasHooks("before_agent_run")) {
    return undefined;
  }
  let result: Awaited<ReturnType<HookRunner["runBeforeAgentRun"]>>;
  try {
    result = await runner.runBeforeAgentRun(structuredClone(event), context);
  } catch {
    result = {
      pluginId: "before_agent_run",
      decision: { outcome: "block", reason: "before_agent_run hook failed" },
    };
  }
  if (result?.decision.outcome !== "block") {
    return undefined;
  }
  const blockedBy = result.pluginId ?? "unknown";
  return { blockedBy, message: resolveBlockMessage(result.decision, { blockedBy }) };
}

/**
 * A fail-closed `before_prompt_build` or `before_model_resolve` registration that throws or
 * times out stops the run like a `before_agent_run` block. The message names only the hook
 * and plugin: the handler's own error text can echo prompt content. Other errors stay with
 * the caller, which keeps its fail-open handling.
 */
export function resolveFailedClosedHookRunBlock(error: unknown): AgentRunBlock | undefined {
  const failure = unwrapHookFailureClosedError(error);
  if (!failure) {
    return undefined;
  }
  return {
    blockedBy: failure.pluginId,
    message: resolveBlockMessage(
      {
        outcome: "block",
        reason: failure.hookName,
        message: `a required plugin check failed (${failure.hookName})`,
      },
      { blockedBy: failure.pluginId },
    ),
  };
}

/**
 * Callers outside an attempt refuse the turn through the preflight owner: no model call, no
 * fallback candidate, and the block message as the user-facing copy.
 */
export function createFailedClosedHookPreflightError(
  error: unknown,
): AgentHarnessPreflightError | undefined {
  const block = resolveFailedClosedHookRunBlock(error);
  return block
    ? new AgentHarnessPreflightError(block.message, { cause: error, userMessage: block.message })
    : undefined;
}

export function buildAgentRunBlockedUserMessage(runId: string, block: AgentRunBlock) {
  const timestamp = Date.now();
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text: block.message }],
    timestamp,
    idempotencyKey: `hook-block:before_agent_run:user:${runId}`,
    __openclaw: { beforeAgentRunBlocked: { blockedBy: block.blockedBy, blockedAt: timestamp } },
  };
}
