import { Type } from "typebox";
import { SESSIONS_SPAWN_ALLOW_MESSAGING_DESCRIPTION } from "../tool-description-presets.js";
import { ToolInputError } from "./common.js";

export const ALLOW_MESSAGING_SCHEMA = Type.Optional(
  Type.Boolean({ description: SESSIONS_SPAWN_ALLOW_MESSAGING_DESCRIPTION }),
);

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

const schemasWithAllowMessaging = new WeakMap<object, object>();

/**
 * Adds the fork's `allowMessaging` opt-in to upstream's cached spawn schema. Memoized per
 * cached variant, so equivalent tool builds keep one schema identity (upstream caches the
 * variants so repeated turns serialize identical tool definitions).
 */
export function withAllowMessagingSchema<T extends { properties: Record<string, unknown> }>(
  schema: T,
): T {
  let augmented = schemasWithAllowMessaging.get(schema) as T | undefined;
  if (!augmented) {
    augmented = Object.freeze({
      ...schema,
      properties: Object.freeze({ ...schema.properties, allowMessaging: ALLOW_MESSAGING_SCHEMA }),
    }) as T;
    schemasWithAllowMessaging.set(schema, augmented);
  }
  return augmented;
}
