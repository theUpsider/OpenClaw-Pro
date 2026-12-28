import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { z } from "zod";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { AgentDefaultsSchema } from "./zod-schema.agent-defaults.js";
import { AgentEntrySchema } from "./zod-schema.agent-runtime.js";

export { BroadcastSchema } from "./zod-schema.messages.js";

export const AgentIdKeySchema = z
  .string()
  .regex(/^[a-z0-9_][a-z0-9_-]{0,63}$/i, "Invalid agent id");

export const AgentTeamIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Invalid team id");

export const AgentTeamSchema = z.strictObject({
  id: AgentTeamIdSchema,
  label: z.string().trim().min(1).max(80),
  icon: z.string().trim().min(1).max(64).optional(),
  order: z.number().int().min(0).max(1_000_000).optional(),
  parent: AgentTeamIdSchema.optional(),
});

export function addDuplicateAgentIdKeyIssues(
  keys: readonly string[],
  ctx: z.RefinementCtx,
  params: { label: string; path: readonly string[] },
): void {
  const firstKeyByAgentId = new Map<string, string>();
  for (const key of keys) {
    const agentId = normalizeAgentId(key);
    const firstKey = firstKeyByAgentId.get(agentId);
    if (!firstKey) {
      firstKeyByAgentId.set(agentId, key);
      continue;
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [...params.path, key],
      message: `${params.label} keys "${firstKey}" and "${key}" resolve to the same agent id "${agentId}"; rename one key so each agent has a unique id`,
    });
  }
}

const AgentEntryConfigSchema = z.preprocess(
  (value, ctx) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const key of Object.getOwnPropertyNames(value)) {
        if (!isBlockedObjectKey(key)) {
          continue;
        }
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "agent entries must not contain blocked object keys",
        });
        return z.NEVER;
      }
    }
    return value;
  },
  AgentEntrySchema.omit({ id: true }).extend({ default: z.boolean().optional() }),
);

export const AgentsSchema = z
  .strictObject({
    ownership: z.literal("explicit").optional(),
    defaults: z.lazy(() => AgentDefaultsSchema).optional(),
    teams: z.array(AgentTeamSchema).optional(),
    entries: z.record(AgentIdKeySchema, AgentEntryConfigSchema).optional(),
  })
  .superRefine((value, ctx) => {
    const teams = value.teams ?? [];
    const teamIds = new Set<string>();
    for (const [index, team] of teams.entries()) {
      if (teamIds.has(team.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["teams", index, "id"],
          message: `duplicate team id "${team.id}"`,
        });
      }
      teamIds.add(team.id);
    }
    for (const [index, team] of teams.entries()) {
      if (!team.parent) {
        continue;
      }
      if (team.parent === team.id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["teams", index, "parent"],
          message: `team "${team.id}" cannot be its own parent`,
        });
        continue;
      }
      const parent = teams.find((candidate) => candidate.id === team.parent);
      if (!parent) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["teams", index, "parent"],
          message: `team "${team.id}" references unknown parent team "${team.parent}"`,
        });
        continue;
      }
      const seen = new Set([team.id]);
      let ancestor: string | undefined = team.parent;
      let cyclic = false;
      while (ancestor) {
        if (seen.has(ancestor)) {
          cyclic = true;
          break;
        }
        seen.add(ancestor);
        ancestor = teams.find((candidate) => candidate.id === ancestor)?.parent;
      }
      if (cyclic) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["teams", index, "parent"],
          message: `team "${team.id}" has a cyclic parent reference`,
        });
        continue;
      }
      if (parent.parent) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["teams", index, "parent"],
          message: `team "${team.id}" exceeds the maximum of two levels (parent "${team.parent}" is not a top-level team)`,
        });
      }
    }
    const entries = Object.entries(value.entries ?? {});
    if (entries.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["entries"],
        message: "agents.entries must contain at least one configured agent",
      });
    }
    addDuplicateAgentIdKeyIssues(
      entries.map(([key]) => key),
      ctx,
      { label: "agents.entries", path: ["entries"] },
    );
    const marked = entries.filter(([, entry]) => entry.default === true);
    if (marked.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["entries"],
        message: `agents.entries must contain at most one default=true entry (found ${marked.length})`,
      });
    }
    if (value.ownership === "explicit" && marked.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ownership"],
        message: "agents.ownership=explicit cannot be combined with a legacy default=true marker",
      });
    }
    if (entries.length > 1 && marked.length === 0 && value.ownership !== "explicit") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ownership"],
        message:
          'multi-agent rosters require agents.ownership="explicit" or one legacy default=true marker; add agents.ownership="explicit" or run openclaw doctor',
      });
    }
    for (const [key, entry] of entries) {
      if (entry.team !== undefined && !teamIds.has(entry.team)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["entries", key, "team"],
          message: `agent "${key}" references unknown team "${entry.team}"`,
        });
      }
    }
  })
  .optional();

const BindingMatchSchema = z.strictObject({
  channel: z.string(),
  accountId: z.string().optional(),
  peer: z
    .strictObject({
      kind: z.union([z.literal("direct"), z.literal("group"), z.literal("channel")]),
      id: z.string(),
    })
    .optional(),
  guildId: z.string().optional(),
  teamId: z.string().optional(),
  roles: z.array(z.string()).optional(),
});

const BindingSessionSchema = z.strictObject({
  dmScope: z.enum(["main", "per-peer", "per-channel-peer", "per-account-channel-peer"]).optional(),
  groupScope: z.enum(["main", "per-group"]).optional(),
});

const RouteBindingSchema = z.strictObject({
  type: z.literal("route").optional(),
  agentId: z.string(),
  comment: z.string().optional(),
  match: BindingMatchSchema,
  session: BindingSessionSchema.optional(),
});

const AcpBindingSchema = z
  .strictObject({
    type: z.literal("acp"),
    agentId: z.string(),
    comment: z.string().optional(),
    match: BindingMatchSchema,
    acp: z
      .strictObject({
        mode: z.enum(["persistent", "oneshot"]).optional(),
        label: z.string().optional(),
        cwd: z.string().optional(),
        backend: z.string().optional(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    const peerId = normalizeOptionalString(value.match.peer?.id) ?? "";
    if (!peerId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["match", "peer"],
        message: "ACP bindings require match.peer.id to target a concrete conversation.",
      });
    }
  });

export const BindingsSchema = z.array(z.union([RouteBindingSchema, AcpBindingSchema])).optional();
