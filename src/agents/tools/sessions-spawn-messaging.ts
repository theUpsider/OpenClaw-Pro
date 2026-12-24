import { ToolInputError } from "./common.js";

/**
 * Reads the per-child `message` opt-in before the visible/ACP branches run. Only hidden native
 * launch requests carry it, so other runtimes reject it like `lightContext`; collector refusal
 * belongs to spawnSubagentDirect, which also applies the config default for omitted values.
 */
export function readAllowMessaging(
  raw: Record<string, unknown>,
  runtime: "subagent" | "acp",
): boolean | undefined {
  const value = typeof raw.allowMessaging === "boolean" ? raw.allowMessaging : undefined;
  if (value && (runtime === "acp" || raw.visible === true)) {
    throw new ToolInputError(
      'sessions_spawn allowMessaging=true requires a hidden runtime="subagent" child (not ACP or visible).',
    );
  }
  return value;
}
