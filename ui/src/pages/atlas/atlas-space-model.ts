import { z } from "zod";

export type SpaceChoice = { label: string; description?: string; recommended?: boolean };
export type SpaceChoices = { structured: boolean; options: SpaceChoice[] };
export type SpaceLink = { type: string; targetCardId?: string; title?: string };
export type SpaceCard = {
  id: string;
  title: string;
  status: string;
  priority: string;
  labels: string[];
  boardId: string;
  agentId?: string;
  position: number;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  decision: boolean;
  askKind?: string;
  lastProofStatus?: string;
  notice?: string;
  createdByCardId?: string;
  links: SpaceLink[];
  linksTruncated: boolean;
  choices?: SpaceChoices;
  offer?: boolean;
};
export type SpaceDetail = SpaceCard & {
  notes?: string;
  ask?: string;
  claimed: boolean;
  lastProof?: { status: string; createdAt: number; label?: string };
  artifactCount: number;
  openReviewDocumentIds: string[];
  choices: SpaceChoices;
  sessionKey?: string;
};
export type SpaceCursor = { position: number; createdAt: number; id: string };
export type SpaceOverview = { cards: SpaceCard[]; total: number; nextCursor?: SpaceCursor };
export type SpaceDecisionList = { cards: SpaceCard[]; total: number; truncated: boolean };
export type RelationKind = "needs" | "blocks" | "related" | "creates";
export type SpaceEdge = {
  from: string;
  to: string;
  kind: RelationKind;
  raw: string;
};
export type Vec3 = { x: number; y: number; z: number };
export type SpaceCluster = { id: string; anchor: Vec3; count: number };
export type SpaceLayout = {
  positions: Map<string, Vec3>;
  anchors: Map<string, Vec3>;
  clusters: SpaceCluster[];
  steps: number;
  energy: number[];
  lastMovement: number;
  meanClusterDistance: number;
};
export type RelationLabelKey = "needs" | "blocks" | "related" | "creates";

const choice = z
  .object({
    label: z.string().trim().min(1),
    description: z.string().optional(),
    recommended: z.boolean().optional(),
  })
  .passthrough();
const choices = z
  .object({
    structured: z.boolean(),
    options: z.array(choice),
  })
  .passthrough();
const linkSchema = z
  .object({
    type: z.string().trim().min(1),
    targetCardId: z.string().trim().min(1).optional(),
    title: z.string().optional(),
  })
  .passthrough();
const cursor = z.object({
  position: z.number(),
  createdAt: z.number(),
  id: z.string().trim().min(1),
});
const summary = z
  .object({
    id: z.string().trim().min(1),
    title: z.string().trim().min(1),
    status: z.string().trim().min(1),
    priority: z.string().trim().min(1),
    labels: z.array(z.string()),
    boardId: z.string().trim().min(1),
    agentId: z.string().optional(),
    position: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    archived: z.boolean(),
    decision: z.boolean(),
    askKind: z.string().optional(),
    lastProofStatus: z.string().optional(),
    notice: z.string().optional(),
    createdByCardId: z.string().optional(),
    links: z.array(linkSchema).default([]),
    linksTruncated: z.boolean().default(false),
    choices: choices.optional(),
  })
  .passthrough();
const overviewSchema = z
  .object({
    cards: z.array(summary),
    total: z.number().int().nonnegative(),
    nextCursor: cursor.optional().nullable(),
    revision: z.unknown(),
  })
  .passthrough();
const decisionsSchema = z
  .object({
    cards: z.array(summary.extend({ choices })),
    total: z.number().int().nonnegative(),
    truncated: z.boolean(),
    revision: z.unknown(),
  })
  .passthrough();
const detailCardSchema = summary.extend({
  notes: z.string().optional(),
  ask: z.string().optional(),
  claimed: z.boolean(),
  lastProof: z
    .object({
      status: z.string().trim().min(1),
      createdAt: z.number(),
      label: z.string().optional(),
    })
    .optional(),
  artifactCount: z.number().int().nonnegative(),
  openReviewDocumentIds: z.array(z.string()),
  choices,
  sessionKey: z.string().optional(),
});
const detailSchema = z.object({ card: detailCardSchema, revision: z.unknown() }).passthrough();
const writeCardSchema = z
  .object({
    card: z
      .object({
        id: z.string().trim().min(1),
        title: z.string().trim().min(1),
        status: z.string().trim().min(1),
        updatedAt: z.number(),
        priority: z.string().default("normal"),
        labels: z.array(z.string()).default([]),
      })
      .passthrough(),
  })
  .passthrough();

function toCard(raw: z.infer<typeof summary>, offer = false): SpaceCard {
  return {
    id: raw.id,
    title: raw.title,
    status: raw.status,
    priority: raw.priority,
    labels: raw.labels,
    boardId: raw.boardId,
    ...(raw.agentId === undefined ? {} : { agentId: raw.agentId }),
    position: raw.position,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    archived: raw.archived,
    decision: raw.decision,
    ...(raw.askKind === undefined ? {} : { askKind: raw.askKind }),
    ...(raw.lastProofStatus === undefined ? {} : { lastProofStatus: raw.lastProofStatus }),
    ...(raw.notice === undefined ? {} : { notice: raw.notice }),
    ...(raw.createdByCardId === undefined ? {} : { createdByCardId: raw.createdByCardId }),
    links: raw.links,
    linksTruncated: raw.linksTruncated,
    ...(raw.choices === undefined ? {} : { choices: raw.choices }),
    offer,
  };
}

export function parseOverview(value: unknown): SpaceOverview {
  const parsed = overviewSchema.parse(value);
  return {
    cards: parsed.cards.map((card) => toCard(card)),
    total: parsed.total,
    ...(parsed.nextCursor ? { nextCursor: parsed.nextCursor } : {}),
  };
}

export function parseDecisions(value: unknown): SpaceDecisionList {
  const parsed = decisionsSchema.parse(value);
  return {
    cards: parsed.cards.map((card) => toCard(card, true)),
    total: parsed.total,
    truncated: parsed.truncated,
  };
}

export function parseDetail(value: unknown): SpaceDetail {
  const parsed = detailSchema.parse(value);
  const card = toCard(parsed.card);
  return {
    ...card,
    ...(parsed.card.notes === undefined ? {} : { notes: parsed.card.notes }),
    ...(parsed.card.ask === undefined ? {} : { ask: parsed.card.ask }),
    claimed: parsed.card.claimed,
    ...(parsed.card.lastProof === undefined ? {} : { lastProof: parsed.card.lastProof }),
    artifactCount: parsed.card.artifactCount,
    openReviewDocumentIds: parsed.card.openReviewDocumentIds,
    choices: parsed.card.choices,
    ...(parsed.card.sessionKey === undefined ? {} : { sessionKey: parsed.card.sessionKey }),
  };
}

export function parseWriteCard(value: unknown): {
  id: string;
  title: string;
  status: string;
  updatedAt: number;
  priority: string;
  labels: string[];
} {
  return writeCardSchema.parse(value).card;
}

/** Directed edges follow the ontology mapping in atlas-data.ts; proximity never creates an edge. */
export function edgeFromLink(cardId: string, link: SpaceLink): SpaceEdge | undefined {
  const target = link.targetCardId;
  if (!target || target === cardId) {
    return undefined;
  }
  switch (link.type.toLowerCase()) {
    case "parent":
      return { from: cardId, to: target, kind: "needs", raw: "parent" };
    case "child":
      return { from: target, to: cardId, kind: "needs", raw: "child" };
    case "blocks":
      return { from: cardId, to: target, kind: "blocks", raw: "blocks" };
    case "blocked_by":
      return { from: target, to: cardId, kind: "blocks", raw: "blocked_by" };
    case "relates_to":
      return { from: cardId, to: target, kind: "related", raw: "relates_to" };
    default:
      return undefined;
  }
}

export function edgesForCard(card: SpaceCard): SpaceEdge[] {
  const edges: SpaceEdge[] = [];
  if (card.createdByCardId && card.createdByCardId !== card.id) {
    edges.push({
      from: card.createdByCardId,
      to: card.id,
      kind: "creates",
      raw: "createdByCardId",
    });
  }
  for (const link of card.links) {
    const edge = edgeFromLink(card.id, link);
    if (edge) {
      edges.push(edge);
    }
  }
  return edges;
}

export function buildEdges(
  cards: ReadonlyMap<string, SpaceCard>,
  detailEdges: ReadonlyMap<string, SpaceEdge[]>,
): SpaceEdge[] {
  const all: SpaceEdge[] = [];
  const ids = [...cards.keys()].toSorted();
  for (const id of ids) {
    const card = cards.get(id);
    if (!card) {
      continue;
    }
    const replaced = detailEdges.get(id);
    all.push(...(replaced ?? edgesForCard(card)));
  }
  const seen = new Set<string>();
  return all
    .filter((edge) => edge.from !== edge.to && cards.has(edge.from) && cards.has(edge.to))
    .filter((edge) => {
      const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .toSorted((a, b) =>
      a.from === b.from
        ? a.to === b.to
          ? a.kind.localeCompare(b.kind)
          : a.to.localeCompare(b.to)
        : a.from.localeCompare(b.from),
    );
}

export function detailEdgesOf(detail: SpaceDetail): SpaceEdge[] {
  return edgesForCard(detail);
}

export function hashUnit(seed: string, salt: number): number {
  let hash = 2166136261 ^ salt;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 1274126177);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4294967296;
}

export function clusterId(card: Pick<SpaceCard, "boardId">): string {
  return card.boardId.trim() || "default";
}

export function clusterColorIndex(cluster: string, clusters: readonly string[]): number {
  const index = clusters.indexOf(cluster);
  return Math.max(0, index);
}

export function linkDistances(
  origin: string,
  adjacency: ReadonlyMap<string, readonly { otherId: string }[]>,
) {
  const distances = new Map([[origin, 0]]);
  const queue = [origin];
  for (const current of queue) {
    for (const { otherId } of adjacency.get(current) ?? []) {
      if (distances.has(otherId)) {
        continue;
      }
      distances.set(otherId, distances.get(current)! + 1);
      queue.push(otherId);
    }
  }
  return distances;
}

export const initialOrbit = { yaw: 0.62, pitch: 0.28 };

export function cardMark(card: Pick<SpaceCard, "decision" | "notice">) {
  if (card.decision || card.notice === "decision") {
    return "decision";
  }
  switch (card.notice) {
    case "input":
    case "review":
    case "external":
      return card.notice;
    case "blocked":
    case "incident":
      return "alert";
    default:
      return "plain";
  }
}

/**
 * Deterministic 3D layout: explicit cluster anchors from board membership, spring attraction only
 * along explicit directed edges, pairwise repulsion, damping and a fixed step budget. Once the
 * budget is spent positions are frozen; nothing rotates or drifts in the background.
 */
export function layoutSpace(cards: readonly SpaceCard[], edges: readonly SpaceEdge[]): SpaceLayout {
  const sorted = cards.toSorted((a, b) => a.id.localeCompare(b.id));
  const clusters = [...new Set(sorted.map(clusterId))].toSorted();
  const anchors = new Map<string, Vec3>();
  const n = clusters.length;
  const { yaw, pitch } = initialOrbit;
  clusters.forEach((cluster, index) => {
    const ring = n === 7 ? 6 : n;
    const angle = (index / ring) * Math.PI * 2 - (ring === 2 ? 0 : Math.PI / 2);
    const center = n === 1 || index === ring;
    const across = center ? 0 : Math.cos(angle) * (ring <= 3 ? 295 : 397);
    const high = center ? 0 : -Math.sin(angle) * 211;
    const depth = center ? 0 : Math.sin(angle * 2 + 0.4) * 55;
    const along = depth * Math.cos(pitch) - high * Math.sin(pitch);
    anchors.set(cluster, {
      x: across * Math.cos(yaw) + along * Math.sin(yaw),
      y: high * Math.cos(pitch) + depth * Math.sin(pitch),
      z: -across * Math.sin(yaw) + along * Math.cos(yaw),
    });
  });
  const count = sorted.length;
  const indexOf = new Map(sorted.map((card, index) => [card.id, index]));
  const positions: Vec3[] = [];
  const velocities: Vec3[] = [];
  for (const card of sorted) {
    const anchor = anchors.get(clusterId(card)) ?? { x: 0, y: 0, z: 0 };
    const dx = hashUnit(card.id, 11) * 2 - 1;
    const dy = hashUnit(card.id, 23) * 2 - 1;
    const dz = hashUnit(card.id, 37) * 2 - 1;
    const length = Math.hypot(dx, dy, dz) || 1;
    const spread = 34 + hashUnit(card.id, 41) * 70;
    positions.push({
      x: anchor.x + (dx / length) * spread,
      y: anchor.y + (dy / length) * spread,
      z: anchor.z + (dz / length) * spread,
    });
    velocities.push({ x: 0, y: 0, z: 0 });
  }
  const boardById = new Map(sorted.map((card) => [card.id, clusterId(card)]));
  const pairEdges = edges
    .map((edge) => ({
      from: indexOf.get(edge.from),
      to: indexOf.get(edge.to),
      spring: boardById.get(edge.from) === boardById.get(edge.to) ? 0.0075 : 0.0014,
      ideal:
        edge.kind === "creates"
          ? 58
          : edge.kind === "blocks"
            ? 72
            : edge.kind === "needs"
              ? 84
              : 92,
    }))
    .filter(
      (edge): edge is { from: number; to: number; spring: number; ideal: number } =>
        edge.from !== undefined && edge.to !== undefined && edge.from !== edge.to,
    );
  const steps = count > 280 ? 64 : 120;
  const energy: number[] = [];
  let lastMovement = 0;
  for (let step = 0; step < steps; step += 1) {
    const fx = new Float64Array(count);
    const fy = new Float64Array(count);
    const fz = new Float64Array(count);
    for (let i = 0; i < count; i += 1) {
      const card = sorted[i]!;
      const p = positions[i]!;
      const anchor = anchors.get(clusterId(card)) ?? { x: 0, y: 0, z: 0 };
      const gravity = count > 280 ? 0.052 : 0.046;
      fx[i]! += (anchor.x - p.x) * gravity;
      fy[i]! += (anchor.y - p.y) * gravity;
      fz[i]! += (anchor.z - p.z) * gravity;
    }
    const cutoff = count > 280 ? 150 : 190;
    const cutoff2 = cutoff * cutoff;
    for (let i = 0; i < count; i += 1) {
      const a = positions[i]!;
      for (let j = i + 1; j < count; j += 1) {
        const b = positions[j]!;
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dz = a.z - b.z;
        const distance2 = dx * dx + dy * dy + dz * dz;
        if (distance2 > cutoff2) {
          continue;
        }
        const distance = Math.sqrt(distance2) || 0.001;
        const repulsion = 1220 / (distance2 + 40);
        const nx = dx / distance;
        const ny = dy / distance;
        const nz = dz / distance;
        fx[i]! += nx * repulsion;
        fy[i]! += ny * repulsion;
        fz[i]! += nz * repulsion;
        fx[j]! -= nx * repulsion;
        fy[j]! -= ny * repulsion;
        fz[j]! -= nz * repulsion;
      }
    }
    for (const edge of pairEdges) {
      const a = positions[edge.from]!;
      const b = positions[edge.to]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dz = b.z - a.z;
      const distance = Math.hypot(dx, dy, dz) || 0.001;
      const force = (distance - edge.ideal) * edge.spring;
      const nx = dx / distance;
      const ny = dy / distance;
      const nz = dz / distance;
      fx[edge.from]! += nx * force;
      fy[edge.from]! += ny * force;
      fz[edge.from]! += nz * force;
      fx[edge.to]! -= nx * force;
      fy[edge.to]! -= ny * force;
      fz[edge.to]! -= nz * force;
    }
    let maxMove = 0;
    const cooling = Math.max(0.22, 1 - step / (steps * 0.82));
    for (let i = 0; i < count; i += 1) {
      const v = velocities[i]!;
      const damping = 0.78;
      v.x = (v.x + fx[i]! * cooling) * damping;
      v.y = (v.y + fy[i]! * cooling) * damping;
      v.z = (v.z + fz[i]! * cooling) * damping;
      const speed = Math.hypot(v.x, v.y, v.z);
      if (speed > 9) {
        const scale = 9 / speed;
        v.x *= scale;
        v.y *= scale;
        v.z *= scale;
      }
      const p = positions[i]!;
      p.x += v.x;
      p.y += v.y;
      p.z += v.z;
      const radius = Math.hypot(p.x, p.y, p.z);
      const limit = 540;
      if (radius > limit) {
        const scale = limit / radius;
        p.x *= scale;
        p.y *= scale;
        p.z *= scale;
      }
      maxMove = Math.max(maxMove, Math.abs(v.x), Math.abs(v.y), Math.abs(v.z));
    }
    lastMovement = maxMove;
    if (step % 14 === 0 || step === steps - 1) {
      energy.push(Math.round(maxMove * 1000) / 1000);
    }
  }
  const finalPositions = new Map<string, Vec3>();
  sorted.forEach((card, index) => finalPositions.set(card.id, positions[index]!));
  let distanceSum = 0;
  for (const card of sorted) {
    const p = finalPositions.get(card.id)!;
    const anchor = anchors.get(clusterId(card)) ?? { x: 0, y: 0, z: 0 };
    distanceSum += Math.hypot(p.x - anchor.x, p.y - anchor.y, p.z - anchor.z);
  }
  const counts = new Map<string, number>();
  for (const card of sorted) {
    const key = clusterId(card);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    positions: finalPositions,
    anchors,
    clusters: clusters.map((id) => ({ id, anchor: anchors.get(id)!, count: counts.get(id) ?? 0 })),
    steps,
    energy,
    lastMovement: Math.round(lastMovement * 1000) / 1000,
    meanClusterDistance: count ? Math.round((distanceSum / count) * 10) / 10 : 0,
  };
}

export const relationLabelKey: Record<RelationKind, RelationLabelKey> = {
  needs: "needs",
  blocks: "blocks",
  related: "related",
  creates: "creates",
};

export function noticeClasses(notice?: string): string {
  return notice ? `as-notice as-notice-${notice}` : "";
}

export function errorShape(error: unknown): {
  message: string;
  code: string;
  conflict: boolean;
  forbidden: boolean;
} {
  const record = (error && typeof error === "object" ? error : {}) as {
    message?: unknown;
    code?: unknown;
    gatewayCode?: unknown;
    details?: unknown;
  };
  const details = (record.details && typeof record.details === "object" ? record.details : {}) as {
    type?: unknown;
  };
  const code = String(record.gatewayCode ?? record.code ?? "").trim();
  const rawMessage = typeof record.message === "string" ? record.message : String(error ?? "");
  const message = rawMessage.replace(/[\r\n\t]+/g, " ").slice(0, 220);
  const conflict = code === "workboard_conflict" || details.type === "workboard_card_conflict";
  const forbidden =
    code === "FORBIDDEN" ||
    code === "UNAUTHORIZED" ||
    code === "INSUFFICIENT_SCOPE" ||
    /forbidden|permission|not allowed|scope|denied|unauthori[sz]ed/i.test(rawMessage);
  return { message: message || "Unbekannter Fehler", code, conflict, forbidden };
}
