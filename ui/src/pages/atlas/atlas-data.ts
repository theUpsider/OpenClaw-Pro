import {
  isValidWorkboardBoardId,
  WORKBOARD_STATUSES,
  WORKBOARD_LINK_TYPES,
  WORKBOARD_OPERATOR_ASK_KINDS,
} from "@openclaw/workboard-contract";
import { z } from "zod";
import { pathForRoute, pathForWorkboardBoard } from "../../app-route-paths.ts";
import { pathForSession } from "../../app-session-path-builder.ts";

export const methods = {
  cards: "workboard.cards.list",
  sessions: "sessions.list",
  documents: "docreview.documents.list",
  projects: "projects.list",
  jobs: "cron.list",
} as const;
export type Source = keyof typeof methods;
export const sources = [
  "cards",
  "sessions",
  "documents",
  "projects",
  "jobs",
] as const satisfies readonly Source[];
export const places = [
  "research",
  "work",
  "private",
  "operations",
  "experiments",
  "other",
] as const;
export type Place = (typeof places)[number] | "sms";
export type Kind = Source | "boards";
type Relation =
  | "needs"
  | "blocks"
  | "related"
  | "contains"
  | "creates"
  | "conversation"
  | "edited"
  | "requests"
  | "produces"
  | "child"
  | "runs";
type Edge = { from: string; to: string; relation: Relation };
export type Notice = "decision" | "input" | "external" | "incident" | "blocked" | "review";
export type Entry = {
  key: string;
  kind: Kind;
  title: string;
  state?: string;
  owner?: string;
  updated?: number;
  notice?: Notice;
  href?: string;
  edges: Edge[];
  mixed?: boolean;
  preset?: { place: Place; via: "board" | "label"; value: string };
  messaging?: boolean;
  proof?: string;
  artifacts?: number;
  board?: string;
  revision?: string;
};
const id = z.string().trim().min(1);
const reference = id.refine((value) => Boolean(label(value)) && !/(?:^data:|\\)/i.test(value));
const time = z.number().finite().nonnegative().nullish();
const boardId = id.refine(isValidWorkboardBoardId);
const cursor = z.object({ position: z.number(), createdAt: z.number(), id });
type Cursor = number | z.infer<typeof cursor>;
export type Page = { entries: Entry[]; next?: Cursor; rejected: number };

export function parameters(
  source: Source,
  after?: Cursor,
  agentId?: string | null,
  search?: string,
) {
  switch (source) {
    case "cards":
      return after ? { after } : {};
    case "sessions":
      return {
        rowMode: "compact",
        includeDerivedTitles: false,
        includeLastMessage: false,
        source: search ? "sessions-search" : "sessions-page",
        ...(search ? { search, searchTitlesOnly: true, archived: "all" } : {}),
        limit: 75,
        offset: after ?? 0,
        includeGlobal: false,
        includeUnknown: false,
        configuredAgentsOnly: true,
        excludeDock: true,
        ...(agentId ? { agentId } : {}),
      };
    case "jobs":
      return {
        compact: true,
        includeDisabled: true,
        includeDeliveryPreviews: false,
        limit: 75,
        offset: after ?? 0,
      };
    default:
      return {};
  }
}

function label(value: string | undefined) {
  return value &&
    !/(?:https?:|\/\/|www\.|javascript:|data:text|mailto:|\bBearer\s|(?:password|passwort|kennwort|passphrase|token|secret|geheimnis|zugangsdaten|zugangscode|geheimcode|privat(?:er)?[ _-]?schl(?:ü|ue)ssel|api[ _-]?(?:key|schl(?:ü|ue)ssel)|sicherheitsschl(?:ü|ue)ssel)\s*[:=]|[\r\n])/i.test(
      value,
    )
    ? value.slice(0, 200)
    : "";
}

const boardPlaces = new Map<string, Place>([
  ["arbeit", "work"],
  ["work", "work"],
  ["ops", "operations"],
  ["experimente", "experiments"],
  ["experiments", "experiments"],
  ["privat", "private"],
  ["private", "private"],
]);
function preset(board: string, labels: string[] = []): Entry["preset"] {
  const place = boardPlaces.get(board);
  const tags = labels.map((tag) => tag.trim().toLowerCase());
  const privacy = tags.find((tag) => tag === "private" || tag === "privat");
  if (privacy && place !== "private") {
    return { place: "private", via: "label", value: privacy };
  }
  if (place) {
    return { place, via: "board", value: board };
  }
  const study = tags.find((tag) => tag === "research" || tag === "promotion");
  return study ? { place: "research", via: "label", value: study } : undefined;
}

const boardSchema = z.object({
  id: boardId,
  name: id.optional(),
  updatedAt: time,
  archivedAt: time,
  automationJobId: id.optional(),
  kind: id.optional(),
});
const card = z.object({
  id: reference,
  title: id,
  status: z.enum(WORKBOARD_STATUSES),
  updatedAt: time,
  agentId: id.optional(),
  sessionKey: reference.optional(),
  labels: z.array(z.string()).default([]),
  metadata: z
    .object({
      archivedAt: time,
      interaction: z.object({ sessionKey: id }).optional(),
      links: z
        .array(z.object({ type: z.enum(WORKBOARD_LINK_TYPES), targetCardId: id.optional() }))
        .optional(),
      proof: z
        .array(
          z.object({
            status: z.enum(["passed", "failed", "skipped", "unknown"]),
            createdAt: z.number(),
          }),
        )
        .optional(),
      artifacts: z.array(z.unknown()).optional(),
      attachments: z.array(z.unknown()).optional(),
      automation: z
        .object({
          boardId: boardId.optional(),
          createdByCardId: id.optional(),
          askKind: z.enum(WORKBOARD_OPERATOR_ASK_KINDS).optional(),
        })
        .optional(),
      reviewRequests: z.array(z.object({ documentId: id, status: id })).optional(),
    })
    .optional(),
});
const session = z.object({
  key: reference,
  agentId: reference.optional(),
  channel: z.string().nullish(),
  lastChannel: z.string().nullish(),
  lastTo: z.string().nullish(),
  groupChannel: z.string().nullish(),
  origin: z
    .object({
      provider: z.string().nullish(),
      surface: z.string().nullish(),
      from: z.string().nullish(),
      to: z.string().nullish(),
      channel: z.string().nullish(),
    })
    .nullish(),
  deliveryContext: z.object({ channel: z.string().nullish(), to: z.string().nullish() }).nullish(),
  label: id.nullish(),
  displayName: id.nullish(),
  updatedAt: time,
  projectId: id.nullish(),
  parentSessionKey: id.nullish(),
  spawnedBy: id.nullish(),
  status: id.nullish(),
  sessionId: id.nullish(),
  archived: z.boolean().nullish(),
  archivedAt: time,
});
const documentRow = z.object({
  id: reference,
  title: id,
  revisionId: id,
  createdAt: id,
  review: z.object({ state: id, group: id }),
  origin: z.object({ agentId: id, cardId: id.optional(), fallback: z.boolean() }),
});
const job = z.object({
  id: reference,
  name: id,
  updatedAtMs: time,
  enabled: z.boolean(),
  agentId: id.optional(),
  lastRunStatus: id.nullish(),
  lastRunAtMs: time,
});
const project = z.object({ id, displayName: id, agentId: id.optional() });

function noticeFor(row: z.infer<typeof card>, proof?: string): Notice | undefined {
  if (row.metadata?.archivedAt != null || row.status === "done") {
    return undefined;
  }
  if (row.status === "blocked" && row.labels.some((s) => s.trim().toLowerCase() === "decision")) {
    return "decision";
  }
  const kind = row.metadata?.automation?.askKind;
  if (kind && ["triage", "backlog", "todo", "blocked"].includes(row.status)) {
    return kind;
  }
  if (proof === "failed") {
    return "incident";
  }
  if (row.status === "blocked" || row.status === "review") {
    return row.status;
  }
  return undefined;
}

function fromCard(row: z.infer<typeof card>, base: string): Entry {
  const key = "cards:" + row.id;
  const meta = row.metadata;
  const board = meta?.automation?.boardId ?? "default";
  const edges: Edge[] = [{ from: "boards:" + board, to: key, relation: "contains" }];
  const origin = meta?.automation?.createdByCardId;
  if (origin) {
    edges.push({ from: "cards:" + origin, to: key, relation: "creates" });
  }
  if (row.sessionKey) {
    edges.push({ from: "sessions:" + row.sessionKey, to: key, relation: "conversation" });
  }
  if (meta?.interaction) {
    edges.push({ from: "sessions:" + meta.interaction.sessionKey, to: key, relation: "edited" });
  }
  for (const link of meta?.links ?? []) {
    if (!link.targetCardId) {
      continue;
    }
    const target = "cards:" + link.targetCardId;
    switch (link.type) {
      case "parent":
        edges.push({ from: key, to: target, relation: "needs" });
        break;
      case "child":
        edges.push({ from: target, to: key, relation: "needs" });
        break;
      case "blocks":
        edges.push({ from: key, to: target, relation: "blocks" });
        break;
      case "blocked_by":
        edges.push({ from: target, to: key, relation: "blocks" });
        break;
      case "relates_to":
        edges.push({ from: key, to: target, relation: "related" });
        break;
    }
  }
  for (const ref of meta?.reviewRequests ?? []) {
    if (ref.status === "open") {
      edges.push({ from: key, to: "documents:" + ref.documentId, relation: "requests" });
    }
  }
  const proof = meta?.proof?.toSorted((a, b) => b.createdAt - a.createdAt)[0]?.status;
  return {
    key,
    kind: "cards",
    title: label(row.title),
    updated: row.updatedAt ?? undefined,
    owner: label(row.agentId),
    board,
    preset: preset(board, row.labels),
    state: meta?.archivedAt != null ? "archived" : row.status,
    notice: noticeFor(row, proof),
    proof,
    artifacts: (meta?.artifacts?.length ?? 0) + (meta?.attachments?.length ?? 0),
    mixed: board === "default",
    href:
      pathForWorkboardBoard(board, base) +
      "?" +
      new URLSearchParams({ "p.cardId": row.id }).toString(),
    edges,
  };
}

const envelope = z.object({
  cards: z.array(z.unknown()).optional(),
  boards: z.array(z.unknown()).optional(),
  sessions: z.array(z.unknown()).optional(),
  documents: z.array(z.unknown()).optional(),
  projects: z.array(z.unknown()).optional(),
  jobs: z.array(z.unknown()).optional(),
  nextCursor: cursor.nullish(),
  hasMore: z.boolean().optional(),
  nextOffset: z.number().int().nonnegative().nullish(),
  total: z.number().optional(),
});

export function readPage(
  source: Source,
  raw: unknown,
  base: string,
  fallbackAgent: string,
  after?: Cursor,
): Page {
  const data = envelope.parse(raw);
  const rows = data[source];
  if (!rows) {
    throw new Error("Missing list");
  }
  const result: Page = { entries: [], rejected: 0 };
  function collect<T>(input: unknown[], schema: z.ZodType<T>, map: (row: T) => Entry) {
    for (const item of input) {
      const parsed = schema.safeParse(item);
      if (parsed.success) {
        result.entries.push(map(parsed.data));
      } else {
        result.rejected++;
      }
    }
  }
  switch (source) {
    case "cards":
      if (!data.boards) {
        result.rejected++;
      }
      collect(data.boards ?? [], boardSchema, (row) => {
        const key = "boards:" + row.id;
        return {
          key,
          kind: "boards",
          title: label(row.name ?? row.id),
          state: row.archivedAt != null ? "archived" : label(row.kind ?? "cards"),
          mixed: row.id === "default",
          preset: preset(row.id),
          updated: row.updatedAt ?? undefined,
          href: pathForWorkboardBoard(row.id, base),
          edges: row.automationJobId
            ? [{ from: "jobs:" + row.automationJobId, to: key, relation: "runs" }]
            : [],
        };
      });
      collect(rows, card, (row) => fromCard(row, base));
      result.next = data.nextCursor ?? undefined;
      if (
        data.nextCursor &&
        typeof after === "object" &&
        after.id === data.nextCursor.id &&
        after.position === data.nextCursor.position &&
        after.createdAt === data.nextCursor.createdAt
      ) {
        throw new Error("Repeated cursor");
      }
      break;
    case "sessions":
      collect(rows, session, (row) => {
        const key = "sessions:" + row.key;
        const edges: Edge[] = [];
        const parent = row.parentSessionKey ?? row.spawnedBy;
        if (parent) {
          edges.push({ from: "sessions:" + parent, to: key, relation: "child" });
        }
        if (row.projectId) {
          edges.push({ from: "projects:" + row.projectId, to: key, relation: "contains" });
        }
        return {
          key,
          kind: "sessions",
          messaging: [
            row.key,
            row.channel,
            row.lastChannel,
            row.groupChannel,
            row.origin?.provider,
            row.origin?.surface,
            row.origin?.channel,
            row.deliveryContext?.channel,
            row.deliveryContext?.to,
            row.origin?.from,
            row.origin?.to,
            row.lastTo,
          ].some((field) => field && /(?:^|:)sms(?:$|:)/i.test(field.trim())),
          title: label(row.label ?? row.displayName ?? undefined),
          state:
            row.archived || row.archivedAt != null ? "archived" : label(row.status ?? undefined),
          updated: row.updatedAt ?? undefined,
          owner: label(row.agentId),
          revision: row.sessionId ?? undefined,
          edges,
          href:
            pathForSession("chat", row.agentId ?? fallbackAgent, row.key, base, {
              exactKey: true,
            }) ?? undefined,
        };
      });
      break;
    case "projects":
      collect(rows, project, (row) => ({
        key: "projects:" + row.id,
        kind: "projects",
        title: label(row.displayName),
        owner: label(row.agentId),
        edges: [],
        href: pathForRoute("projects", base),
      }));
      break;
    case "jobs":
      collect(rows, job, (row) => ({
        key: "jobs:" + row.id,
        kind: "jobs",
        title: label(row.name),
        owner: label(row.agentId),
        state: row.enabled ? "enabled" : "disabled",
        notice: row.lastRunStatus === "error" ? "incident" : undefined,
        updated: Math.max(row.updatedAtMs ?? 0, row.lastRunAtMs ?? 0) || undefined,
        edges: [],
        href: pathForRoute("cron", base) + "?" + new URLSearchParams({ job: row.id }).toString(),
      }));
      break;
    case "documents":
      collect(rows, documentRow, (row) => {
        const key = "documents:" + row.id;
        return {
          key,
          kind: "documents",
          title: label(row.title),
          state: label(row.review.state),
          notice:
            row.review.group === "technical"
              ? "incident"
              : row.review.group === "waiting"
                ? "review"
                : undefined,
          owner: row.origin.fallback ? undefined : label(row.origin.agentId),
          revision: row.revisionId,
          edges:
            row.origin.cardId && !row.origin.fallback
              ? [{ from: "cards:" + row.origin.cardId, to: key, relation: "produces" }]
              : [],
          href: base + "/openreview?" + new URLSearchParams({ "p.documentId": row.id }).toString(),
        };
      });
  }
  if (source === "jobs" || source === "sessions") {
    const offset = typeof after === "number" ? after : 0;
    if (data.hasMore ?? (data.total !== undefined && data.total > offset + rows.length)) {
      result.next = data.nextOffset ?? offset + rows.length;
      if (result.next <= offset || !rows.length) {
        throw new Error("Invalid page");
      }
    }
  }
  return result;
}

export function connections(entries: Entry[]) {
  const byKey = new Map(entries.map((row) => [row.key, row]));
  const around = new Map<string, Edge[]>();
  const seen = new Set<string>();
  for (const row of entries) {
    for (const edge of row.edges) {
      const signature = JSON.stringify(edge);
      if (seen.has(signature) || edge.from === edge.to) {
        continue;
      }
      seen.add(signature);
      for (const key of [edge.from, edge.to]) {
        const list = around.get(key) ?? [];
        list.push(edge);
        around.set(key, list);
      }
    }
  }
  return { byKey, around };
}
