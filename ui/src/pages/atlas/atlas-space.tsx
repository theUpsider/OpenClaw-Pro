import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createInterval } from "../../lib/reactive/timers.ts";
import type { AtlasScope } from "./atlas-owner.ts";
import {
  buildEdges,
  cardMark,
  initialOrbit,
  linkDistances,
  clusterId,
  edgeFromLink,
  errorShape,
  layoutSpace,
  parseDecisions,
  parseDetail,
  parseOverview,
  parseWriteCard,
  type RelationKind,
  type SpaceCard,
  type SpaceCursor,
  type SpaceDetail,
  type SpaceEdge,
  type Vec3,
} from "./atlas-space-model.ts";

type Mode = "3d" | "flat";
type NoticeFilter = "all" | "decision" | "input" | "incident";
type Pose = { yaw: number; pitch: number; distance: number; target: Vec3 };
type TrailStep = {
  id: string;
  title: string;
  via?: { kind: RelationKind; outgoing: boolean; fromTitle: string };
};
type Outcome = {
  tone: "ok" | "partial" | "error";
  cardId: string;
  title: string;
  answer?: string;
  text: string;
  fresh?: string;
  verified?: boolean;
};
type Metrics = {
  startMs: number;
  overview: { calls: number; bytes: number; ms: number };
  decisions: { calls: number; bytes: number; ms: number };
  detail: { calls: number; bytes: number; ms: number };
};
type Hit = { id: string; x: number; y: number; r: number; depth: number };

const encoder = new TextEncoder();
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const bytesOf = (value: unknown) => encoder.encode(JSON.stringify(value ?? null)).length;
const formatBytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
const formatTime = (value?: number) =>
  value
    ? new Date(value).toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" })
    : "—";
const truncate = (value: string, length: number) =>
  value.length > length ? value.slice(0, length - 1) + "…" : value;
const relationLabel = (kind: RelationKind, outgoing = true) =>
  outgoing ? t(`atlasPage.space.rel.${kind}`) : t(`atlasPage.space.inverse.${kind}`);
const linkLabel = (raw: string) => {
  const key = raw.toLowerCase();
  return ["parent", "child", "blocks", "blocked_by", "relates_to"].includes(key)
    ? t(`atlasPage.space.link.${key}`)
    : raw;
};
const statusLabel = (status: string) => {
  const known = [
    "triage",
    "backlog",
    "todo",
    "scheduled",
    "ready",
    "running",
    "review",
    "blocked",
    "done",
  ];
  return known.includes(status) ? t(`atlasPage.space.status.${status}`) : status;
};
const priorityLabel = (priority: string) =>
  ["urgent", "high", "normal", "low"].includes(priority)
    ? t(`atlasPage.space.priority.${priority}`)
    : priority;
const noticeLabel = (notice?: string) =>
  notice ? t(`atlasPage.notice.${notice}`) : t("atlasPage.space.noNotice");
const relColorVar: Record<RelationKind, string> = {
  needs: "--session-color-cyan",
  blocks: "--session-color-red",
  related: "--session-color-purple",
  creates: "--session-color-green",
};
const marks = {
  plain: "M 1 0 A 1 1 0 1 1 -1 0 A 1 1 0 1 1 1 0 Z",
  decision: "M0 -1.32 L1.22 0 0 1.32 -1.22 0Z",
  input: "M-.38 -1.1 H.38 V-.38 H1.1 V.38 H.38 V1.1 H-.38 V.38 H-1.1 V-.38 H-.38Z",
  review: "M-1 -1 H1 V1 H-1Z",
  external: "M-1 -1 H1 L.32 0 1 1 H-1 L-.32 0Z",
  alert: "M0 -1.3 L1.23 .92 H-1.23Z",
} as const;
const shapeKeys = ["plain", "decision", "input", "review", "external", "alert"] as const;
const clusterColorVars = [
  "--session-color-cyan",
  "--session-color-blue",
  "--session-color-purple",
  "--session-color-green",
  "--session-color-yellow",
  "--session-color-orange",
  "--session-color-pink",
  "--control-ui-environment-gray-ink",
];

function withAlpha(color: string, alpha: number): string {
  const hex = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(hex)) {
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return hex;
}
type Box = { x: number; y: number; w: number; h: number };
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w + 3 && a.x + a.w + 3 > b.x && a.y < b.y + b.h + 3 && a.y + a.h + 3 > b.y;
const clusterCode = (index: number) => String(index + 1).padStart(2, "0");

export function AtlasSpace(props: { scope: AtlasScope; active?: boolean }) {
  const canRead = () => props.scope.spaceRead ?? props.scope.read ?? true;
  const canWrite = () => props.scope.spaceWrite === true;

  const [catalog, setCatalog] = createSignal<Map<string, SpaceCard>>(new Map());
  const [catalogState, setCatalogState] = createSignal<{
    total: number;
    loaded: number;
    nextCursor?: SpaceCursor;
    loading: boolean;
    error?: string;
  }>({ total: 0, loaded: 0, loading: true });
  const [searchCards, setSearchCards] = createSignal<Map<string, SpaceCard>>(new Map());
  const [searchState, setSearchState] = createSignal<{
    query: string;
    total: number;
    loaded: number;
    nextCursor?: SpaceCursor;
    loading: boolean;
    error?: string;
  }>({ query: "", total: 0, loaded: 0, loading: false });
  const [queryInput, setQueryInput] = createSignal("");
  const [decisionState, setDecisionState] = createSignal<{
    cards: SpaceCard[];
    total: number;
    truncated: boolean;
    loading: boolean;
    error?: string;
  }>({ cards: [], total: 0, truncated: false, loading: true });
  const [held, setHeld] = createSignal<Map<string, SpaceCard>>(new Map());

  const [trail, setTrail] = createSignal<TrailStep[]>([]);
  const [detail, setDetail] = createSignal<SpaceDetail | undefined>();
  const [detailLoading, setDetailLoading] = createSignal(false);
  const [detailError, setDetailError] = createSignal<string | undefined>();
  const [pinnedId, setPinnedId] = createSignal<string | undefined>();
  const [hoverId, setHoverId] = createSignal<string | undefined>();
  const [mode, setMode] = createSignal<Mode>(
    typeof window !== "undefined" && window.matchMedia("(max-width: 900px)").matches
      ? "flat"
      : "3d",
  );
  const [clusterDim, setClusterDim] = createSignal<Set<string>>(new Set());
  const [noticeFilter, setNoticeFilter] = createSignal<NoticeFilter>("all");
  const [flatLimit, setFlatLimit] = createSignal(60);

  const reducedQuery =
    typeof window !== "undefined" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const [reducedMotion, setReducedMotion] = createSignal(reducedQuery?.matches ?? false);
  const [motion, setMotion] = createSignal(!(reducedQuery?.matches ?? false));

  const [pickedOption, setPickedOption] = createSignal("");
  const [customAnswer, setCustomAnswer] = createSignal("");
  const [reviewed, setReviewed] = createSignal<{ id: string; updatedAt: number; answer: string }>();
  const confirmOpen = () => reviewed() !== undefined;
  const [busy, setBusy] = createSignal(false);
  let actionBusy = false;
  const [outcome, setOutcome] = createSignal<Outcome | undefined>();
  // Partial writes belong to their card even if the user left it before the reply.
  const [partialWrites, setPartialWrites] = createSignal(new Map<string, Outcome>());
  function rememberPartial(result: Outcome) {
    setPartialWrites((previous) => new Map(previous).set(result.cardId, result));
  }
  const [metrics, setMetrics] = createSignal<Metrics>({
    startMs: 0,
    overview: { calls: 0, bytes: 0, ms: 0 },
    decisions: { calls: 0, bytes: 0, ms: 0 },
    detail: { calls: 0, bytes: 0, ms: 0 },
  });

  const selectedId = () => trail().at(-1)?.id;
  const searchActive = () => searchState().query.trim().length > 0;

  const graphCards = createMemo(() => {
    const search = searchActive();
    const cards = new Map(search ? searchCards() : catalog());
    if (!search) {
      for (const offer of decisionState().cards) {
        const existing = cards.get(offer.id);
        if (!existing || existing.updatedAt < offer.updatedAt) {
          cards.set(offer.id, offer);
        } else if (existing.updatedAt === offer.updatedAt) {
          cards.set(offer.id, { ...existing, choices: offer.choices, offer: true });
        }
      }
    }
    // A followed link may lead outside the current index or search page.
    const path = search ? new Set(trail().map((step) => step.id)) : undefined;
    for (const [id, extra] of held()) {
      if (path && !path.has(id)) {
        continue;
      }
      if ((cards.get(id)?.updatedAt ?? -1) <= extra.updatedAt) {
        cards.set(id, extra);
      }
    }
    return cards;
  });

  const edges = createMemo(() => buildEdges(graphCards()));
  const layout = createMemo(() => layoutSpace([...graphCards().values()], edges()));

  const adjacency = createMemo(() => {
    const map = new Map<string, Array<{ edge: SpaceEdge; otherId: string; outgoing: boolean }>>();
    for (const edge of edges()) {
      const push = (id: string, otherId: string, outgoing: boolean) => {
        const list = map.get(id) ?? [];
        list.push({ edge, otherId, outgoing });
        map.set(id, list);
      };
      push(edge.from, edge.to, true);
      push(edge.to, edge.from, false);
    }
    return map;
  });

  const neighborsOf = (id?: string) => (id ? (adjacency().get(id) ?? []) : []);

  function isDimmed(card: SpaceCard): boolean {
    const clusters = clusterDim();
    if (clusters.size > 0 && !clusters.has(clusterId(card))) {
      return true;
    }
    if (noticeFilter() !== "all" && card.notice !== noticeFilter()) {
      return true;
    }
    const selected = selectedId();
    if (selected) {
      if (card.id === selected || card.id === pinnedId() || card.id === hoverId()) {
        return false;
      }
      const neighbors = neighborsOf(selected);
      if (neighbors.some((item) => item.otherId === card.id)) {
        return false;
      }
      return true;
    }
    return false;
  }

  const matchedCount = createMemo(
    () => [...graphCards().values()].filter((card) => !isDimmed(card)).length,
  );

  const orderedCards = createMemo(() => {
    const rank: Record<string, number> = {
      decision: 0,
      input: 1,
      incident: 2,
      external: 3,
      blocked: 4,
      review: 5,
    };
    return [...graphCards().values()].toSorted(
      (a, b) =>
        (rank[a.notice ?? ""] ?? 9) - (rank[b.notice ?? ""] ?? 9) ||
        (b.decision ? 1 : 0) - (a.decision ? 1 : 0) ||
        b.updatedAt - a.updatedAt,
    );
  });

  const entries = createMemo(() => {
    if (searchActive()) {
      return [];
    }
    const offers = decisionState()
      .cards.slice(0, 3)
      .map((card) => ({
        card,
        question: card.title,
      }));
    if (offers.length > 0) {
      return offers;
    }
    return orderedCards()
      .slice(0, 3)
      .map((card) => ({ card, question: card.title }));
  });

  // Request plumbing -------------------------------------------------------
  let retired = false;
  let overviewController: AbortController | undefined;
  let detailController: AbortController | undefined;
  let detailToken = 0;
  let decisionController: AbortController | undefined;
  let actionController: AbortController | undefined;

  const addMetric = (
    slot: "overview" | "decisions" | "detail",
    result: { ms: number; bytes: number },
  ) => {
    setMetrics((previous) => ({
      ...previous,
      [slot]: {
        calls: previous[slot].calls + 1,
        bytes: previous[slot].bytes + result.bytes,
        ms: previous[slot].ms + result.ms,
      },
    }));
  };

  async function tracked(
    method: string,
    params: object,
    signal: AbortSignal,
    slot: "overview" | "decisions" | "detail",
  ) {
    const started = performance.now();
    const data = await props.scope.request(method, params, signal);
    const ms = Math.round(performance.now() - started);
    const bytes = bytesOf(data);
    if (!signal.aborted && !retired) {
      addMetric(slot, { ms, bytes });
    }
    return { data, ms, bytes };
  }

  function resetMetrics() {
    setMetrics({
      startMs: 0,
      overview: { calls: 0, bytes: 0, ms: 0 },
      decisions: { calls: 0, bytes: 0, ms: 0 },
      detail: { calls: 0, bytes: 0, ms: 0 },
    });
  }

  async function loadOverviewPage(options: {
    query: string;
    append?: boolean;
    cursor?: SpaceCursor;
    silent?: boolean;
  }) {
    overviewController?.abort();
    const controller = new AbortController();
    overviewController = controller;
    const { query, append = false, cursor, silent = false } = options;
    const searching = query.trim().length > 0;
    if (searching) {
      setSearchState((previous) => ({
        ...previous,
        query,
        loading: !silent,
        error: undefined,
      }));
    } else {
      setCatalogState((previous) => ({ ...previous, loading: !silent, error: undefined }));
    }
    try {
      const params: Record<string, unknown> = { limit: 200 };
      if (searching) {
        params.q = query.trim();
      }
      if (cursor) {
        params.after = cursor;
      }
      const { data } = await tracked(
        "workboard.cards.overview",
        params,
        controller.signal,
        "overview",
      );
      if (controller.signal.aborted || retired) {
        return;
      }
      const page = parseOverview(data);
      scheduleDraw();
      if (searching) {
        if (!append && searchState().query !== query) {
          return;
        }
        setSearchCards((previous) => {
          const next = append ? new Map(previous) : new Map<string, SpaceCard>();
          for (const card of page.cards) {
            next.set(card.id, card);
          }
          return next;
        });
        setSearchState((previous) => ({
          query,
          total: page.total,
          loaded: (append ? previous.loaded : 0) + page.cards.length,
          nextCursor: page.nextCursor,
          loading: false,
        }));
      } else {
        setCatalog((previous) => {
          const next = append ? new Map(previous) : new Map<string, SpaceCard>();
          for (const card of page.cards) {
            next.set(card.id, card);
          }
          return next;
        });
        setCatalogState((previous) => ({
          total: page.total,
          loaded: (append ? previous.loaded : 0) + page.cards.length,
          nextCursor: page.nextCursor,
          loading: false,
        }));
      }
    } catch (error) {
      if (controller.signal.aborted || retired) {
        return;
      }
      const info = errorShape(error);
      const message = info.forbidden
        ? t("atlasPage.space.readDenied")
        : t("atlasPage.space.readFailed", { message: info.message });
      if (searching) {
        setSearchState((previous) => ({
          ...previous,
          loading: false,
          error: message,
        }));
      } else {
        setCatalogState((previous) => ({
          ...previous,
          loading: false,
          error: message,
        }));
      }
    }
  }

  async function loadDecisions(silent = false) {
    decisionController?.abort();
    const controller = new AbortController();
    decisionController = controller;
    setDecisionState((previous) => ({ ...previous, loading: !silent, error: undefined }));
    try {
      const { data } = await tracked(
        "workboard.cards.decisions",
        { limit: 100 },
        controller.signal,
        "decisions",
      );
      if (controller.signal.aborted || retired) {
        return;
      }
      const list = parseDecisions(data);
      scheduleDraw();
      setDecisionState({
        cards: list.cards,
        total: list.total,
        truncated: list.truncated,
        loading: false,
      });
    } catch (error) {
      if (controller.signal.aborted || retired) {
        return;
      }
      const info = errorShape(error);
      setDecisionState((previous) => ({
        ...previous,
        loading: false,
        error: info.forbidden
          ? t("atlasPage.space.decisionsDenied")
          : t("atlasPage.space.decisionsFailed", { message: info.message }),
      }));
    }
  }

  function applyDetailToGraphs(value: SpaceDetail) {
    scheduleDraw();
    // Limit off-page context independently of how many links the user follows.
    const pin = pinnedId();
    setHeld((previous) => {
      const next = new Map(previous);
      next.delete(value.id);
      next.set(value.id, value);
      if (next.size > 24) {
        for (const id of next.keys()) {
          if (id !== pin) {
            next.delete(id);
            break;
          }
        }
      }
      return next;
    });
    const updateMap = (map: Map<string, SpaceCard>) => {
      const existing = map.get(value.id);
      return existing && existing.updatedAt <= value.updatedAt
        ? new Map(map).set(value.id, value)
        : map;
    };
    setCatalog(updateMap);
    setSearchCards(updateMap);
    setDecisionState((previous) => {
      if (
        !previous.cards.some((offer) => offer.id === value.id && offer.updatedAt <= value.updatedAt)
      ) {
        return previous;
      }
      return {
        ...previous,
        cards: previous.cards.map((offer) => (offer.id === value.id ? value : offer)),
      };
    });
  }

  async function fetchDetail(id: string, signal: AbortSignal): Promise<SpaceDetail> {
    const { data } = await tracked("workboard.cards.detail", { id }, signal, "detail");
    const card = parseDetail(data);
    if (card.id !== id) {
      throw new Error("Unexpected card id in detail response");
    }
    return card;
  }

  async function loadDetail(
    id: string,
    options: { keepOutcome?: boolean; focusOnLoad?: boolean } = {},
  ) {
    detailController?.abort();
    const controller = new AbortController();
    detailController = controller;
    const token = ++detailToken;
    setDetailLoading(true);
    setDetailError(undefined);
    setDetail(undefined);
    setPickedOption("");
    setCustomAnswer("");
    setReviewed(undefined);
    if (!options.keepOutcome) {
      setOutcome(undefined);
    }
    try {
      const fresh = await fetchDetail(id, controller.signal);
      if (token !== detailToken || controller.signal.aborted || retired) {
        return;
      }
      setDetail(fresh);
      applyDetailToGraphs(fresh);
      setTrail((previous) =>
        previous.map((step) =>
          step.id === id && step.title !== fresh.title ? { ...step, title: fresh.title } : step,
        ),
      );
      if (options.focusOnLoad) {
        requestAnimationFrame(() => {
          if (!retired && token === detailToken) {
            focusNode(id);
          }
        });
      }
    } catch (error) {
      if (token !== detailToken || controller.signal.aborted || retired) {
        return;
      }
      scheduleDraw();
      setHeld((previous) => {
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
      const info = errorShape(error);
      setDetailError(
        info.forbidden
          ? t("atlasPage.space.detailDenied")
          : t("atlasPage.space.detailFailed", { message: info.message }),
      );
    } finally {
      if (token === detailToken && !retired) {
        setDetailLoading(false);
      }
    }
  }

  // Camera and poses -------------------------------------------------------
  const defaultPose = (): Pose => ({
    ...initialOrbit,
    distance: 780,
    target: { x: 0, y: 0, z: 0 },
  });
  const cam: Pose = defaultPose();
  const capturePose = (): Pose => ({
    yaw: cam.yaw,
    pitch: cam.pitch,
    distance: cam.distance,
    target: { ...cam.target },
  });
  const applyPose = (pose: Pose) => {
    cam.yaw = pose.yaw;
    cam.pitch = pose.pitch;
    cam.distance = pose.distance;
    cam.target = { ...pose.target };
    scheduleDraw();
  };
  let entryPose: Pose | undefined;
  let poseStack: Pose[] = [];
  let cameraRaf = 0;

  function animatePose(to: Pose, duration = 380) {
    if (cameraRaf) {
      cancelAnimationFrame(cameraRaf);
      cameraRaf = 0;
    }
    if (reducedMotion() || !motion()) {
      applyPose(to);
      return;
    }
    const from = capturePose();
    const started = performance.now();
    const tickPose = (now: number) => {
      const progress = Math.min(1, (now - started) / duration);
      const ease = 1 - (1 - progress) ** 3;
      cam.yaw = from.yaw + (to.yaw - from.yaw) * ease;
      cam.pitch = from.pitch + (to.pitch - from.pitch) * ease;
      cam.distance = from.distance + (to.distance - from.distance) * ease;
      cam.target = {
        x: from.target.x + (to.target.x - from.target.x) * ease,
        y: from.target.y + (to.target.y - from.target.y) * ease,
        z: from.target.z + (to.target.z - from.target.z) * ease,
      };
      scheduleDraw();
      if (progress < 1) {
        cameraRaf = requestAnimationFrame(tickPose);
      } else {
        cameraRaf = 0;
      }
    };
    cameraRaf = requestAnimationFrame(tickPose);
  }

  function focusNode(id: string, animate = true) {
    const position = layout().positions.get(id);
    if (!position) {
      return;
    }
    const to: Pose = {
      yaw: cam.yaw,
      pitch: cam.pitch,
      distance: Math.min(cam.distance, 430),
      target: { ...position },
    };
    if (animate) {
      animatePose(to);
    } else {
      applyPose(to);
    }
  }

  function resetCamera() {
    animatePose(defaultPose());
  }

  // Selection, trail, detail ----------------------------------------------
  function openNode(
    id: string,
    options: { via?: TrailStep["via"]; linkedTitle?: string; focus?: boolean } = {},
  ) {
    const card = graphCards().get(id);
    const title = card?.title ?? options.linkedTitle;
    if (!title) {
      return;
    }
    changeHoverId(undefined);
    const current = trail();
    if (current.at(-1)?.id === id) {
      // Repeated selection keeps trail, pose history and open inputs untouched.
      if (options.focus !== false) {
        focusNode(id);
      }
      return;
    }
    if (current.length === 0) {
      entryPose = capturePose();
      poseStack = [];
    } else {
      poseStack.push(capturePose());
    }
    const step: TrailStep = { id, title, ...(options.via ? { via: options.via } : {}) };
    scheduleDraw();
    setTrail((previous) => {
      if (previous.at(-1)?.id === id) {
        return previous;
      }
      return [...previous, step];
    });
    if (outcome()?.cardId !== id) {
      setOutcome(undefined);
    }
    if (card && options.focus !== false) {
      focusNode(id);
    }
    void loadDetail(id, { focusOnLoad: !card && options.focus !== false });
  }

  function closeDetail() {
    scheduleDraw();
    detailController?.abort();
    detailToken += 1;
    setTrail([]);
    setDetail(undefined);
    setDetailError(undefined);
    setDetailLoading(false);
    setReviewed(undefined);
    setPickedOption("");
    setCustomAnswer("");
    setOutcome(undefined);
    if (entryPose) {
      animatePose(entryPose);
      entryPose = undefined;
    }
    poseStack = [];
  }

  function goBack() {
    const current = trail();
    if (current.length <= 1) {
      closeDetail();
      return;
    }
    const previousStep = current.at(-2)!;
    setTrail(current.slice(0, -1));
    scheduleDraw();
    setReviewed(undefined);
    setPickedOption("");
    setCustomAnswer("");
    setDetail(undefined);
    setDetailError(undefined);
    setOutcome(undefined);
    const pose = poseStack.pop();
    if (pose) {
      animatePose(pose);
    } else {
      focusNode(previousStep.id);
    }
    void loadDetail(previousStep.id);
  }

  function jumpToStep(index: number) {
    const current = trail();
    if (index < 0 || index >= current.length - 1) {
      return;
    }
    const removed = current.length - 1 - index;
    setTrail(current.slice(0, index + 1));
    scheduleDraw();
    poseStack = poseStack.slice(0, Math.max(0, poseStack.length - removed));
    setDetail(undefined);
    setOutcome(undefined);
    setReviewed(undefined);
    const step = current[index]!;
    focusNode(step.id);
    void loadDetail(step.id);
  }

  function openLinkedCard(id: string, title: string, raw: string) {
    const from = detail();
    if (!from) {
      return;
    }
    const edge = edgeFromLink(from.id, { type: raw, targetCardId: id });
    const kind = raw === "createdByCardId" ? "creates" : edge?.kind;
    openNode(id, {
      linkedTitle: title,
      via: kind ? { kind, outgoing: edge?.from === from.id, fromTitle: from.title } : undefined,
    });
  }

  // Actions ----------------------------------------------------------------
  const answerValue = () => {
    const d = detail();
    if (!d) {
      return "";
    }
    const options = d.choices.options;
    if (options.length > 0) {
      return options.find((option) => option.label === pickedOption())?.label ?? "";
    }
    return customAnswer().trim();
  };

  async function refreshSourcesForAction() {
    const query = searchState().query;
    await Promise.allSettled([loadOverviewPage({ query, silent: true }), loadDecisions(true)]);
  }

  function isCurrent(id: string, token: number) {
    return !retired && token === detailToken && selectedId() === id;
  }

  async function recoverAfterAction(id: string, token: number, outcomeUpdate: Outcome) {
    if (outcomeUpdate.tone === "partial") {
      rememberPartial(outcomeUpdate);
    }
    if (!isCurrent(id, token)) {
      await refreshSourcesForAction();
      return;
    }
    detailController?.abort();
    setDetail(undefined);
    setDetailError(undefined);
    setReviewed(undefined);
    setPickedOption("");
    setCustomAnswer("");
    setOutcome(outcomeUpdate);
    await refreshSourcesForAction();
    if (!isCurrent(id, token)) {
      return;
    }
    await loadDetail(id, { keepOutcome: true });
  }

  function reviewDecision() {
    const card = detail();
    const answer = answerValue();
    if (card && !actionBusy && !detailLoading() && eligibility().eligible && answer) {
      setReviewed({ id: card.id, updatedAt: card.updatedAt, answer });
    }
  }

  async function confirmDecision() {
    const d = detail();
    const decision = reviewed();
    if (
      actionBusy ||
      busy() ||
      retired ||
      detailLoading() ||
      detailError() ||
      !d ||
      !decision ||
      !canWrite() ||
      !eligibility().eligible ||
      selectedId() !== d.id ||
      decision.id !== d.id ||
      decision.updatedAt !== d.updatedAt ||
      !decision.answer ||
      decision.answer !== answerValue()
    ) {
      return;
    }
    const { answer } = decision;
    const token = detailToken;
    actionBusy = true;
    setBusy(true);
    setOutcome(undefined);
    actionController?.abort();
    const controller = new AbortController();
    actionController = controller;
    const id = d.id;
    const displayedUpdatedAt = d.updatedAt;
    let stage: "comment" | "move" = "comment";
    let commentRevision: number | undefined;
    try {
      const comment = await tracked(
        "workboard.cards.comment",
        { id, body: `Decision: ${answer}`, expectedUpdatedAt: displayedUpdatedAt },
        controller.signal,
        "detail",
      );
      const commentCard = parseWriteCard(comment.data);
      if (commentCard.id !== id) {
        throw Object.assign(new Error("Unexpected card id in comment response"), {
          code: "INVALID_RESPONSE",
        });
      }
      commentRevision = commentCard.updatedAt;
      if (retired || controller.signal.aborted) {
        return;
      }
      stage = "move";
      if (!canWrite()) {
        throw Object.assign(new Error("Missing write access"), { code: "FORBIDDEN" });
      }
      const peers = [...graphCards().values()].filter(
        (card) => card.id !== id && card.status === "ready" && card.boardId === d.boardId,
      );
      const position = Math.max(0, d.position, ...peers.map((card) => card.position)) + 1000;
      const move = await tracked(
        "workboard.cards.move",
        {
          id,
          status: "ready",
          position,
          expectedUpdatedAt: commentRevision,
          labelsRemove: ["decision"],
        },
        controller.signal,
        "detail",
      );
      const movedCard = parseWriteCard(move.data);
      if (movedCard.id !== id) {
        throw Object.assign(new Error("Unexpected card id in move response"), {
          code: "INVALID_RESPONSE",
        });
      }
      const verifiedByResponse =
        movedCard.status === "ready" &&
        !movedCard.labels.some((label) => label.trim().toLowerCase() === "decision");
      if (retired || controller.signal.aborted) {
        return;
      }
      scheduleDraw();
      setHeld((previous) => {
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
      const unverified: Outcome = {
        tone: "partial",
        cardId: id,
        title: d.title,
        answer,
        text: t("atlasPage.space.decisionUnverified"),
      };
      await refreshSourcesForAction();
      if (!isCurrent(id, token)) {
        if (!retired) {
          rememberPartial(unverified);
        }
        return;
      }
      let fresh: SpaceDetail | undefined;
      try {
        fresh = await fetchDetail(id, controller.signal);
      } catch {
        fresh = undefined;
      }
      if (!isCurrent(id, token)) {
        if (!retired) {
          rememberPartial(unverified);
        }
        return;
      }
      if (fresh) {
        applyDetailToGraphs(fresh);
      }
      setDetail(fresh);
      const verified =
        verifiedByResponse &&
        fresh !== undefined &&
        fresh.status === "ready" &&
        !fresh.labels.some((label) => label.trim().toLowerCase() === "decision");
      const freshText = fresh
        ? t("atlasPage.space.freshState", {
            status: statusLabel(fresh.status),
            labels: fresh.labels.length ? fresh.labels.join(", ") : "—",
            time: formatTime(fresh.updatedAt),
          })
        : t("atlasPage.space.freshFailed");
      if (verified) {
        setPartialWrites((previous) => {
          const next = new Map(previous);
          next.delete(id);
          return next;
        });
      } else {
        rememberPartial(unverified);
      }
      setOutcome({
        ...unverified,
        tone: verified ? "ok" : "partial",
        verified,
        text: verified ? t("atlasPage.space.decisionSaved") : unverified.text,
        fresh: freshText,
      });
      setReviewed(undefined);
      setPickedOption("");
      setCustomAnswer("");
      setDetailError(fresh ? undefined : t("atlasPage.space.freshFailed"));
    } catch (error) {
      if (retired) {
        return;
      }
      const info = errorShape(error);
      if (stage === "comment") {
        const rejected = Boolean(info.code);
        const text = info.conflict
          ? t("atlasPage.space.conflict")
          : info.forbidden
            ? t("atlasPage.space.writeDenied")
            : rejected
              ? t("atlasPage.space.commentRejected", { message: info.message })
              : t("atlasPage.space.commentUnclear", { message: info.message });
        await recoverAfterAction(id, token, {
          tone: info.conflict || info.forbidden || rejected ? "error" : "partial",
          cardId: id,
          title: d.title,
          answer,
          text,
        });
      } else {
        const text = info.forbidden
          ? t("atlasPage.space.partialForbidden")
          : info.conflict
            ? t("atlasPage.space.partialConflict")
            : t("atlasPage.space.partialFailed", { message: info.message });
        await recoverAfterAction(id, token, {
          tone: "partial",
          cardId: id,
          title: d.title,
          answer,
          text,
        });
      }
    } finally {
      actionBusy = false;
      if (!retired) {
        setBusy(false);
      }
    }
  }

  function submitSearch(event: SubmitEvent) {
    event.preventDefault();
    const value = queryInput().trim().slice(0, 120);
    if (value) {
      closeDetail();
      setSearchCards(new Map());
      setSearchState({
        query: value,
        total: 0,
        loaded: 0,
        loading: true,
      });
      void loadOverviewPage({ query: value });
    } else {
      clearSearch();
    }
  }

  function clearSearch() {
    setQueryInput("");
    setSearchState({ query: "", total: 0, loaded: 0, loading: false });
    closeDetail();
    setHeld(new Map());
    setSearchCards(new Map());
    void loadOverviewPage({ query: "" });
    void loadDecisions();
  }

  function refreshView() {
    if (actionBusy) {
      return;
    }
    resetMetrics();
    const started = performance.now();
    setHeld(new Map());
    scheduleDraw();
    const id = selectedId();
    if (id) {
      void loadDetail(id, { keepOutcome: true });
    }
    void Promise.allSettled([
      loadOverviewPage({ query: searchState().query }),
      loadDecisions(),
    ]).then(() => {
      if (retired) {
        return;
      }
      setMetrics((previous) => ({
        ...previous,
        startMs: Math.round(performance.now() - started),
      }));
    });
  }

  function loadMore() {
    if (searchActive()) {
      const state = searchState();
      if (state.nextCursor && !state.loading && state.loaded < 400) {
        void loadOverviewPage({ query: state.query, append: true, cursor: state.nextCursor });
      }
      return;
    }
    const state = catalogState();
    if (state.nextCursor && !state.loading && state.loaded < 400) {
      void loadOverviewPage({ query: "", append: true, cursor: state.nextCursor });
    }
  }

  function toggleCluster(cluster: string) {
    scheduleDraw();
    setClusterDim((previous) => {
      const next = new Set(previous);
      if (next.has(cluster)) {
        next.delete(cluster);
      } else {
        next.add(cluster);
      }
      return next;
    });
  }

  function filterNotices(next: NoticeFilter) {
    scheduleDraw();
    setNoticeFilter(next);
  }

  // Canvas -----------------------------------------------------------------
  const focusCard = () => {
    const cards = graphCards();
    return (
      cards.get(hoverId() ?? "") ?? cards.get(selectedId() ?? "") ?? cards.get(pinnedId() ?? "")
    );
  };
  const compareFrom = () => (hoverId() && hoverId() !== selectedId() ? selectedId() : pinnedId());
  const distances = createMemo(() => {
    const origin = compareFrom();
    return origin && graphCards().has(origin) ? linkDistances(origin, adjacency()) : undefined;
  });
  const focusInfo = createMemo(() => {
    const card = focusCard();
    if (!card) {
      return undefined;
    }
    const links = neighborsOf(card.id);
    const compareId = compareFrom();
    const compare = compareId && card.id !== compareId ? graphCards().get(compareId) : undefined;
    const steps = compare ? distances()?.get(card.id) : undefined;
    const comparison = compare
      ? [
          compare.id === selectedId()
            ? t("atlasPage.space.toSelection")
            : t("atlasPage.space.toPin"),
          steps === undefined
            ? t("atlasPage.space.noPath")
            : t("atlasPage.space.hops", { count: String(steps) }),
        ].join(" · ")
      : "";
    const first = compare
      ? links.find((item) => item.otherId === compare.id)
      : (links.find((item) => item.edge.kind === "blocks") ??
        links.find((item) => item.edge.kind === "needs") ??
        links[0]);
    const other = first ? graphCards().get(first.otherId) : undefined;
    const relation =
      first && other
        ? relationLabel(first.edge.kind, first.outgoing) + " " + other.title
        : compare
          ? t(
              clusterId(card) === clusterId(compare)
                ? "atlasPage.space.sameBoard"
                : "atlasPage.space.otherBoard",
            )
          : "";
    const board = clusterId(card);
    const index = layout().clusters.findIndex((c) => c.id === board);
    const notice = card.decision ? "decision" : card.notice;
    return {
      card,
      board,
      index,
      relation,
      comparison,
      count: links.length,
      kind: notice ? noticeLabel(notice) : t("atlasPage.space.cardMark"),
      meta: [
        statusLabel(card.status),
        ...(card.priority === "normal" ? [] : [priorityLabel(card.priority)]),
        card.agentId || t("atlasPage.space.unassigned"),
      ].join(" · "),
    };
  });
  let focusBox: HTMLDivElement | undefined;
  const paths = new Map<string, Path2D>();
  let canvas: HTMLCanvasElement | undefined;
  let stage: HTMLDivElement | undefined;
  let drawRaf = 0;
  let hits: Hit[] = [];
  const pointerMap = new Map<number, { x: number; y: number }>();
  let pinch: { start: number; distance: number } | undefined;
  let drag: { pointerId: number; lastX: number; lastY: number; moved: boolean } | undefined;

  function scheduleDraw() {
    if (retired || drawRaf) {
      return;
    }
    drawRaf = requestAnimationFrame(() => {
      drawRaf = 0;
      drawCanvas();
    });
  }

  function changeHoverId(id: string | undefined) {
    if (id !== hoverId()) {
      setHoverId(id);
      scheduleDraw();
    }
  }

  function changePinnedId(update: (value: string | undefined) => string | undefined) {
    setPinnedId(update);
    scheduleDraw();
  }

  function changeMotion(update: boolean | ((value: boolean) => boolean)) {
    setMotion(update);
    scheduleDraw();
  }

  function cssColor(name: string, fallback: string): string {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  }

  function pickAt(x: number, y: number): string | undefined {
    let best: Hit | undefined;
    let nearest = Infinity;
    for (const hit of hits) {
      const distance = Math.hypot(x - hit.x, y - hit.y);
      if (distance <= Math.max(hit.r + 5, 12) && distance < nearest) {
        best = hit;
        nearest = distance;
      }
    }
    return best?.id;
  }

  function drawCanvas(now = performance.now()) {
    const el = canvas;
    if (!el || !el.isConnected || mode() !== "3d") {
      return;
    }
    const rect = el.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (el.width !== Math.round(width * dpr) || el.height !== Math.round(height * dpr)) {
      el.width = Math.round(width * dpr);
      el.height = Math.round(height * dpr);
    }
    const context = el.getContext("2d");
    if (!context) {
      return;
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);

    const cards = graphCards();
    const { positions, anchors, clusters } = layout();
    const edgesNow = edges();
    const selected = selectedId();
    const pinned = pinnedId();
    const hovered = hoverId();
    const neighborIds = new Set(neighborsOf(selected).map((item) => item.otherId));
    const highlightedEdges = selected
      ? edgesNow.filter((edge) => edge.from === selected || edge.to === selected)
      : [];
    const highlightedIds = new Set<string>();
    for (const edge of highlightedEdges) {
      highlightedIds.add(`${edge.from}|${edge.to}|${edge.kind}`);
    }

    const cosPitch = Math.cos(cam.pitch);
    const sinPitch = Math.sin(cam.pitch);
    const sinYaw = Math.sin(cam.yaw);
    const cosYaw = Math.cos(cam.yaw);
    const camPos = {
      x: cam.target.x + cam.distance * cosPitch * sinYaw,
      y: cam.target.y + cam.distance * sinPitch,
      z: cam.target.z + cam.distance * cosPitch * cosYaw,
    };
    const forward = { x: -cosPitch * sinYaw, y: -sinPitch, z: -cosPitch * cosYaw };
    const rightLen = Math.hypot(-forward.z, forward.x) || 1;
    const right = { x: -forward.z / rightLen, y: 0, z: forward.x / rightLen };
    const up = {
      x: right.y * forward.z - right.z * forward.y,
      y: right.z * forward.x - right.x * forward.z,
      z: right.x * forward.y - right.y * forward.x,
    };
    const focal = (0.5 * Math.min(height, width / 1.36)) / Math.tan((54 * Math.PI) / 360);
    const project = (point: Vec3) => {
      const rx = point.x - camPos.x;
      const ry = point.y - camPos.y;
      const rz = point.z - camPos.z;
      const xc = rx * right.x + ry * right.y + rz * right.z;
      const yc = rx * up.x + ry * up.y + rz * up.z;
      const depth = rx * forward.x + ry * forward.y + rz * forward.z;
      if (depth < 24) {
        return undefined;
      }
      const scale = focal / depth;
      return { x: width / 2 + xc * scale, y: height / 2 - yc * scale, depth, scale };
    };

    const palette = clusterColorVars.map((name, index) =>
      cssColor(
        name,
        ["#66bccb", "#93c5fd", "#d8b4fe", "#86efac", "#fcd34d", "#eaa36a", "#df8cb9", "#cbd5e1"][
          index
        ]!,
      ),
    );
    const clusterNames = clusters.map((cluster) => cluster.id);
    const colorOf = (card: SpaceCard) => {
      const cluster = clusterId(card);
      const index = clusterNames.indexOf(cluster);
      return palette[index % palette.length]!;
    };
    const relationColor = (kind: RelationKind) => cssColor(relColorVar[kind], "#66bccb");
    const ink = cssColor("--text-strong", "#f4f4f5");
    const muted = cssColor("--muted", "#8b8b94");

    const background = cssColor("--bg", "#101216");
    const occupied: Box[] = [];
    const fits = (box: Box) =>
      box.x >= 3 &&
      box.y >= 3 &&
      box.x + box.w <= width - 3 &&
      box.y + box.h <= height - 3 &&
      !occupied.some((b) => overlaps(b, box));
    const wells = clusters.flatMap((cluster, index) => {
      const p = project(anchors.get(cluster.id) ?? cluster.anchor);
      if (!p) {
        return [];
      }
      const color = palette[index % palette.length]!;
      const dim = clusterDim().size > 0 && !clusterDim().has(cluster.id);
      const radius = Math.max(25, (85 + Math.min(42, Math.cbrt(cluster.count) * 6)) * p.scale);
      context.globalAlpha = dim ? 0.13 : selected ? 0.36 : 1;
      const gradient = context.createRadialGradient(p.x, p.y, 0, p.x, p.y, radius);
      gradient.addColorStop(0, withAlpha(color, 0.22));
      gradient.addColorStop(1, withAlpha(color, 0.05));
      context.beginPath();
      context.arc(p.x, p.y, radius, 0, Math.PI * 2);
      context.fillStyle = gradient;
      context.fill();
      context.strokeStyle = withAlpha(color, 0.48);
      context.lineWidth = 1;
      context.stroke();
      return [{ cluster, index, p, color, dim, radius }];
    });

    // Project nodes.
    type ProjectedNode = {
      card: SpaceCard;
      x: number;
      y: number;
      depth: number;
      scale: number;
      radius: number;
      dim: boolean;
    };
    const nodes: ProjectedNode[] = [];
    for (const card of cards.values()) {
      const position = positions.get(card.id);
      if (!position) {
        continue;
      }
      const projected = project(position);
      if (!projected) {
        continue;
      }
      const baseRadius = cardMark(card) === "plain" ? 6.6 : card.decision ? 11 : 8;
      nodes.push({
        card,
        ...projected,
        radius: clamp(baseRadius * projected.scale, card.decision ? 5.2 : 2.4, 17),
        dim: isDimmed(card),
      });
    }
    const focus = focusCard();
    nodes.sort(
      (a, b) =>
        Number(a.card.id === focus?.id) - Number(b.card.id === focus?.id) ||
        Number(a.card.decision) - Number(b.card.decision) ||
        b.depth - a.depth,
    );
    const projectedById = new Map(nodes.map((node) => [node.card.id, node]));

    const activeNode = focus && projectedById.get(focus.id);
    const panel = focusBox;
    let labelBox: Box | undefined;
    if (panel) {
      const visible =
        activeNode &&
        activeNode.x >= 0 &&
        activeNode.x <= width &&
        activeNode.y >= 0 &&
        activeNode.y <= height;
      panel.style.visibility = visible ? "visible" : "hidden";
      if (activeNode && visible) {
        const { x, y, radius } = activeNode;
        const w = panel.offsetWidth,
          h = panel.offsetHeight;
        const gap = radius + 19;
        const possible = [
          { x: x + gap, y: y - h / 2 },
          { x: x - gap - w, y: y - h / 2 },
          { x: x - w / 2, y: y + gap },
          { x: x - w / 2, y: y - gap - h },
        ].map((pos) => ({
          x: clamp(pos.x, 6, width - w - 6),
          y: clamp(pos.y, 6, height - h - 6),
          w,
          h,
        }));
        const score = (box: Box) => {
          let cost = 0;
          for (const node of nodes) {
            if (node.dim && node !== activeNode) {
              continue;
            }
            const r = node.radius + 5;
            if (overlaps(box, { x: node.x - r, y: node.y - r, w: 2 * r, h: 2 * r })) {
              cost +=
                node === activeNode
                  ? 10000
                  : node.card.id === selected || neighborIds.has(node.card.id)
                    ? 200
                    : node.card.decision
                      ? 30
                      : 1;
            }
          }
          return cost;
        };
        labelBox = possible
          .map((box) => ({ box, cost: score(box) }))
          .toSorted((a, b) => a.cost - b.cost)[0]!.box;
        occupied.push(labelBox);
        const box = labelBox;
        const transform = `translate(${Math.round(box.x)}px,${Math.round(box.y)}px)`;
        if (panel.style.transform !== transform) {
          panel.style.transform = transform;
        }
        context.globalAlpha = 1;
        context.strokeStyle = colorOf(activeNode.card);
        context.lineWidth = 1.6;
        context.beginPath();
        context.moveTo(x, y);
        context.lineTo(clamp(x, box.x, box.x + w), clamp(y, box.y, box.y + h));
        context.stroke();
      }
    }
    for (const node of nodes) {
      if (
        node === activeNode ||
        node.card.id === selected ||
        neighborIds.has(node.card.id) ||
        node.card.decision
      ) {
        const r = node.radius + 4;
        occupied.push({ x: node.x - r, y: node.y - r, w: 2 * r, h: 2 * r });
      }
    }
    for (const edge of edgesNow) {
      const from = projectedById.get(edge.from);
      const to = projectedById.get(edge.to);
      if (!from || !to) {
        continue;
      }
      const key = `${edge.from}|${edge.to}|${edge.kind}`;
      const active =
        highlightedIds.has(key) ||
        (hovered !== undefined && (edge.from === hovered || edge.to === hovered));
      const dim = from.dim && to.dim;
      if (!active && (selected || hovered || edgesNow.length > 100)) {
        continue;
      }
      const color = relationColor(edge.kind);
      context.globalAlpha = active ? 0.94 : dim ? 0.035 : 0.12;
      context.strokeStyle = active ? color : muted;
      context.lineWidth = active ? 1.5 : 0.65;
      context.beginPath();
      context.moveTo(from.x, from.y);
      context.lineTo(to.x, to.y);
      context.stroke();
      const angle = Math.atan2(to.y - from.y, to.x - from.x);
      const arrowSize = active ? 7 : 4;
      const arrowX = to.x - Math.cos(angle) * (to.radius + 4);
      const arrowY = to.y - Math.sin(angle) * (to.radius + 4);
      context.fillStyle = active ? color : muted;
      context.beginPath();
      context.moveTo(arrowX, arrowY);
      context.lineTo(
        arrowX - Math.cos(angle - 0.42) * arrowSize,
        arrowY - Math.sin(angle - 0.42) * arrowSize,
      );
      context.lineTo(
        arrowX - Math.cos(angle + 0.42) * arrowSize,
        arrowY - Math.sin(angle + 0.42) * arrowSize,
      );
      context.closePath();
      context.fill();
    }

    // Edge labels and optional semantic direction animation.
    let labelBudget = 10;
    const animate = motion() && !reducedMotion() && Boolean(selected);
    for (const edge of highlightedEdges) {
      const from = projectedById.get(edge.from);
      const to = projectedById.get(edge.to);
      if (!from || !to) {
        continue;
      }
      const color = relationColor(edge.kind);
      if (animate) {
        const phase = (now / 1700 + (edge.from.length + edge.to.length) * 0.13) % 1;
        const px = from.x + (to.x - from.x) * phase;
        const py = from.y + (to.y - from.y) * phase;
        context.globalAlpha = 0.85;
        context.fillStyle = color;
        context.beginPath();
        context.arc(px, py, 2.2, 0, Math.PI * 2);
        context.fill();
      }
    }

    const nextHits: Hit[] = [];
    const compact = width < 530;
    for (const node of nodes) {
      const { x, y, card, radius, depth, dim } = node;
      const primary = node === activeNode || card.id === selected || card.id === pinned;
      const related = neighborIds.has(card.id);
      const color = colorOf(card);
      const mark = cardMark(card);
      let path = paths.get(mark);
      if (!path) {
        path = new Path2D(marks[mark]);
        paths.set(mark, path);
      }
      context.save();
      context.translate(x, y);
      if (primary || related) {
        context.globalAlpha = primary ? 1 : 0.82;
        context.beginPath();
        context.arc(0, 0, radius * 1.24 + 4, 0, Math.PI * 2);
        context.strokeStyle =
          card.id === pinned ? cssColor("--control-ui-environment-amber-ink", "#fcd34d") : ink;
        context.lineWidth = primary ? 2 : 1;
        context.stroke();
      }
      context.globalAlpha =
        primary || related ? 1 : dim ? 0.18 : clamp(1.34 - depth / (cam.distance * 2), 0.56, 1);
      context.scale(radius, radius);
      context.lineJoin = "round";
      context.fillStyle = color;
      context.fill(path);
      context.lineWidth = (mark === "decision" ? 2 : 1) / radius;
      context.strokeStyle = mark === "decision" ? ink : background;
      context.stroke(path);
      if (mark === "decision" || mark === "review") {
        context.fillStyle = background;
        context.beginPath();
        context.arc(0, 0, mark === "decision" ? 0.34 : 0.38, 0, Math.PI * 2);
        context.fill();
      }
      context.restore();
      nextHits.push({ id: card.id, x, y, r: radius, depth });
    }
    hits = nextHits.toReversed();
    let drawn = 0;
    function caption(
      text: string,
      color: string,
      candidates: { x: number; y: number }[],
      board = false,
    ) {
      if (!context) {
        return false;
      }
      context.font = board ? "650 12px system-ui, sans-serif" : "600 11px system-ui, sans-serif";
      const w = Math.ceil(context.measureText(text).width) + 14,
        h = board ? 23 : 19;
      for (const pos of candidates) {
        const box = { x: Math.round(pos.x - w / 2), y: Math.round(pos.y - h / 2), w, h };
        if (!fits(box)) {
          continue;
        }
        occupied.push(box);
        context.globalAlpha = 0.96;
        context.fillStyle = background;
        context.beginPath();
        context.roundRect(box.x, box.y, w, h, board ? 7 : 5);
        context.fill();
        context.strokeStyle = withAlpha(color, board ? 0.78 : 0.5);
        context.lineWidth = 1;
        context.stroke();
        context.fillStyle = board ? color : ink;
        context.textBaseline = "middle";
        context.fillText(text, box.x + 7, box.y + h / 2);
        drawn++;
        return true;
      }
      return false;
    }
    for (const edge of highlightedEdges) {
      const from = projectedById.get(edge.from),
        to = projectedById.get(edge.to);
      if (!from || !to || labelBudget <= 0) {
        continue;
      }
      if (
        caption(
          relationLabel(edge.kind),
          relationColor(edge.kind),
          [0.5, 0.34, 0.66, 0.2, 0.8].map((fraction) => ({
            x: from.x + (to.x - from.x) * fraction,
            y: from.y + (to.y - from.y) * fraction,
          })),
        )
      ) {
        labelBudget--;
      }
    }
    if (!selected) {
      for (const { cluster, p, index, dim, color, radius } of wells) {
        if (dim || p.x < 0 || p.y < 0 || p.x > width || p.y > height) {
          continue;
        }
        const captionText = compact
          ? clusterCode(index) + " " + truncate(cluster.id, 11)
          : clusterCode(index) + "   " + truncate(cluster.id, 20) + "  ·  " + cluster.count;
        const sign = p.y > height / 2 ? 1 : -1;
        const y = clamp(p.y + sign * (radius + 6), 16, height - 16);
        const x = clamp(p.x, compact ? 48 : 72, width - (compact ? 48 : 72));
        caption(
          captionText,
          color,
          [
            { x, y },
            { x, y: p.y - sign * (radius + 7) },
            { x: x + 25, y },
            { x: x - 25, y },
          ],
          true,
        );
      }
    }
    let remaining = compact ? 2 : 6;
    for (const node of nodes) {
      if (remaining <= 0) {
        break;
      }
      if (
        node.dim ||
        node === activeNode ||
        !(neighborIds.has(node.card.id) || node.card.id === selected || node.card.id === pinned)
      ) {
        continue;
      }
      const { x, y, radius } = node;
      if (x < 0 || x > width || y < 0 || y > height) {
        continue;
      }
      const offset = radius + 21;
      if (
        caption(truncate(node.card.title, compact ? 16 : 27), colorOf(node.card), [
          { x, y: y + offset },
          { x, y: y - offset },
          { x: x + 72, y: y + offset },
          { x: x - 72, y: y - offset },
        ])
      ) {
        remaining--;
      }
    }
    context.globalAlpha = 1;
    el.dataset.camera = [
      cam.yaw.toFixed(3),
      cam.pitch.toFixed(3),
      cam.distance.toFixed(0),
      cam.target.x.toFixed(0),
      cam.target.y.toFixed(0),
      cam.target.z.toFixed(0),
    ].join(",");
    el.dataset.hits = String(hits.length);
    el.dataset.edges = String(edgesNow.length);
    el.dataset.highlighted = String(highlightedEdges.length);
    el.dataset.labels = String(drawn + Number(Boolean(labelBox)));
    el.dataset.topHit = hits.length
      ? `${Math.round(hits[0]!.x)},${Math.round(hits[0]!.y)},${hits[0]!.id}`
      : "";
    const freeHit = hits.find(
      (hit) =>
        pickAt(Math.round(hit.x), Math.round(hit.y)) === hit.id &&
        hit.x >= width * 0.15 &&
        hit.x <= width * 0.82 &&
        hit.y >= Math.max(54, height * 0.22) &&
        hit.y <= height * 0.62,
    );
    el.dataset.hitFree = freeHit
      ? `${Math.round(freeHit.x)},${Math.round(freeHit.y)},${freeHit.id}`
      : "";
  }

  // Pointer handling -------------------------------------------------------
  function localPoint(event: PointerEvent): { x: number; y: number } {
    const rect = canvas!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }
  function onPointerDown(event: PointerEvent) {
    if (event.button !== undefined && event.button !== 0 && event.pointerType === "mouse") {
      return;
    }
    const el = canvas;
    if (!el) {
      return;
    }
    el.focus({ preventScroll: true });
    el.setPointerCapture?.(event.pointerId);
    const point = localPoint(event);
    pointerMap.set(event.pointerId, point);
    if (cameraRaf) {
      cancelAnimationFrame(cameraRaf);
      cameraRaf = 0;
    }
    if (pointerMap.size === 1) {
      drag = {
        pointerId: event.pointerId,
        lastX: point.x,
        lastY: point.y,
        moved: false,
      };
      pinch = undefined;
    } else if (pointerMap.size === 2) {
      const points = [...pointerMap.values()];
      const distance = Math.hypot(points[0]!.x - points[1]!.x, points[0]!.y - points[1]!.y);
      pinch = { start: distance || 1, distance: cam.distance };
      drag = undefined;
    }
  }
  function onPointerMove(event: PointerEvent) {
    const point = localPoint(event);
    if (pointerMap.has(event.pointerId)) {
      pointerMap.set(event.pointerId, point);
    }
    if (pointerMap.size >= 2 && pinch) {
      const points = [...pointerMap.values()];
      const distance = Math.hypot(points[0]!.x - points[1]!.x, points[0]!.y - points[1]!.y);
      cam.distance = clamp((pinch.distance * pinch.start) / Math.max(1, distance), 240, 1500);
      scheduleDraw();
      return;
    }
    if (drag && drag.pointerId === event.pointerId) {
      const dx = point.x - drag.lastX;
      const dy = point.y - drag.lastY;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 3) {
        drag.moved = true;
      }
      if (drag.moved) {
        cam.yaw -= dx * 0.0055;
        cam.pitch = clamp(cam.pitch + dy * 0.0045, -1.32, 1.32);
        drag.lastX = point.x;
        drag.lastY = point.y;
        scheduleDraw();
      }
      return;
    }
    const hit = pickAt(point.x, point.y);
    if (hit !== hoverId()) {
      changeHoverId(hit);
    }
  }
  function onPointerUp(event: PointerEvent) {
    const el = canvas;
    el?.releasePointerCapture?.(event.pointerId);
    pointerMap.delete(event.pointerId);
    if (pointerMap.size < 2) {
      pinch = undefined;
    }
    if (drag && drag.pointerId === event.pointerId) {
      const wasTap = !drag.moved;
      drag = undefined;
      if (wasTap) {
        const point = localPoint(event);
        const id = pickAt(point.x, point.y);
        if (id) {
          openNode(id);
        }
      }
    }
  }
  function onPointerLeave() {
    if (!drag) {
      changeHoverId(undefined);
    }
  }
  function onWheel(event: WheelEvent) {
    event.preventDefault();
    cam.distance = clamp(cam.distance * Math.exp(event.deltaY * 0.0011), 240, 1500);
    scheduleDraw();
  }
  function onKeyDown(event: KeyboardEvent) {
    const list = orderedCards().filter((card) => !isDimmed(card));
    if (!list.length) {
      return;
    }
    const currentIndex = hoverId() ? list.findIndex((card) => card.id === hoverId()) : -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      const next = list[(currentIndex + 1 + list.length) % list.length]!;
      changeHoverId(next.id);
      focusNode(next.id);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = list[(currentIndex - 1 + list.length) % list.length]!;
      changeHoverId(next.id);
      focusNode(next.id);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const id = hoverId() ?? list[0]!.id;
      openNode(id);
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (trail().length > 0) {
        goBack();
      }
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      cam.distance = clamp(cam.distance * 0.86, 240, 1500);
      scheduleDraw();
    } else if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      cam.distance = clamp(cam.distance / 0.86, 240, 1500);
      scheduleDraw();
    } else if (event.key === "0") {
      event.preventDefault();
      resetCamera();
    }
  }

  // Lifecycle and optional motion -----------------------------------------
  onSettled(() => {
    let stopListening: (() => void) | undefined;
    if (reducedQuery) {
      stopListening = listen(reducedQuery, "change", (event) => {
        setReducedMotion(event.matches);
        scheduleDraw();
        if (event.matches) {
          changeMotion(false);
        }
      });
    }
    const observer = new ResizeObserver(() => scheduleDraw());
    if (stage) {
      observer.observe(stage);
    }
    if (canRead()) {
      const started = performance.now();
      resetMetrics();
      void Promise.allSettled([loadOverviewPage({ query: "" }), loadDecisions()]).then(() => {
        if (!retired) {
          setMetrics((previous) => ({
            ...previous,
            startMs: Math.round(performance.now() - started),
          }));
        }
      });
    } else {
      setCatalogState({ total: 0, loaded: 0, loading: false });
      setDecisionState({ cards: [], total: 0, truncated: false, loading: false });
    }
    return () => {
      retired = true;
      overviewController?.abort();
      decisionController?.abort();
      detailController?.abort();
      actionController?.abort();
      if (cameraRaf) {
        cancelAnimationFrame(cameraRaf);
      }
      if (drawRaf) {
        cancelAnimationFrame(drawRaf);
      }
      stopListening?.();
      observer.disconnect();
    };
  });

  // Static views redraw only on interaction or a data change. Animate selected links at ~30 fps.
  createInterval(scheduleDraw, () =>
    props.active !== false && mode() === "3d" && motion() && !reducedMotion() && selectedId()
      ? 32
      : undefined,
  );

  const metricsText = createMemo(() => {
    const value = metrics();
    const overview = searchActive() ? searchState() : catalogState();
    const total = searchActive() ? searchState().total : catalogState().total;
    const loaded = overview.loaded;
    const calls = value.overview.calls + value.decisions.calls;
    const bytes = value.overview.bytes + value.decisions.bytes;
    const parts = [
      t("atlasPage.space.metricsStart", {
        calls: String(calls),
        size: formatBytes(bytes),
        ms: String(value.startMs || value.overview.ms),
      }),
      t("atlasPage.space.metricsLoaded", {
        loaded: String(loaded),
        total: String(total),
      }),
      t("atlasPage.space.metricsDetail", { calls: String(value.detail.calls) }),
    ];
    if (value.decisions.calls > 0) {
      parts.push(t("atlasPage.space.metricsDecisions", { total: String(decisionState().total) }));
    }
    return parts.join(" · ");
  });

  const selectedCard = () => graphCards().get(selectedId() ?? "");
  const whyText = createMemo(() => {
    const steps = trail();
    const last = steps.at(-1);
    if (!last) {
      return "";
    }
    if (last.via) {
      return t("atlasPage.space.whyEdge", {
        relation: relationLabel(last.via.kind, last.via.outgoing),
        from: last.via.fromTitle,
      });
    }
    const card = selectedCard();
    const cluster = card ? clusterId(card) : "";
    return t("atlasPage.space.whyCluster", { cluster });
  });

  const directNeighbors = createMemo(() => {
    const id = selectedId();
    if (!id) {
      return [];
    }
    return neighborsOf(id).map((item) => ({
      edge: item.edge,
      otherId: item.otherId,
      outgoing: item.outgoing,
      title: graphCards().get(item.otherId)?.title ?? item.otherId,
    }));
  });

  const linkRows = createMemo(() => {
    const d = detail();
    if (!d) {
      return [];
    }
    const rows: Array<{
      raw: string;
      label: string;
      title: string;
      targetId?: string;
    }> = [];
    if (d.createdByCardId) {
      rows.push({
        raw: "createdByCardId",
        label: t("atlasPage.space.link.created"),
        title: graphCards().get(d.createdByCardId)?.title ?? d.createdByCardId,
        targetId: d.createdByCardId,
      });
    }
    for (const link of d.links) {
      rows.push({
        raw: link.type,
        label: linkLabel(link.type),
        title:
          (link.targetCardId ? graphCards().get(link.targetCardId)?.title : undefined) ??
          link.title ??
          link.targetCardId ??
          t("atlasPage.space.unknownTarget"),
        ...(link.targetCardId ? { targetId: link.targetCardId } : {}),
      });
    }
    return rows;
  });

  const eligibility = createMemo(() => {
    const d = detail();
    if (!d) {
      return { eligible: false, reason: "" };
    }
    if (!d.decision) {
      return { eligible: false, reason: t("atlasPage.space.notDecision") };
    }
    if (d.archived) {
      return { eligible: false, reason: t("atlasPage.space.archivedReason") };
    }
    if (d.claimed) {
      return { eligible: false, reason: t("atlasPage.space.claimedReason") };
    }
    if (!canWrite()) {
      return { eligible: false, reason: t("atlasPage.space.noWrite") };
    }
    if (d.status !== "blocked") {
      return { eligible: false, reason: t("atlasPage.space.statusReason") };
    }
    return { eligible: true, reason: "" };
  });

  const decisionOptions = () => detail()?.choices.options ?? [];
  const currentAnswer = () => answerValue();
  const outcomeAt = () => {
    const id = selectedId();
    if (!id) {
      return undefined;
    }
    return outcome()?.cardId === id ? outcome() : partialWrites().get(id);
  };

  const stageHint = () => {
    if (!canRead()) {
      return t("atlasPage.space.readDenied");
    }
    if (catalogState().loading && graphCards().size === 0) {
      return t("atlasPage.space.loadingIndex");
    }
    if (catalogState().error && graphCards().size === 0) {
      return catalogState().error!;
    }
    return t("atlasPage.space.stageHint");
  };

  return (
    <section
      class="atlas-space"
      aria-label={t("tabs.atlas")}
      data-mode={mode()}
      data-motion={motion() && !reducedMotion() ? "on" : "off"}
      data-reduced={reducedMotion() ? "true" : "false"}
      data-selected={selectedId() ?? ""}
      data-nodes={String(graphCards().size)}
      data-layout-steps={String(layout().steps)}
      data-layout-last-move={String(layout().lastMovement)}
      data-truncated={
        searchActive()
          ? String(searchState().total > searchState().loaded)
          : String(catalogState().total > catalogState().loaded)
      }
      data-write={canWrite() ? "true" : "false"}
    >
      <header class="as-head">
        <div class="as-heading">
          <small class="as-kicker">◈ {t("atlasPage.space.kicker")}</small>
          <h1>{t("atlasPage.space.title")}</h1>
          <p class="as-sub">{t("atlasPage.space.subtitle")}</p>
        </div>
        <div class="as-headtools">
          <div class="as-mode" role="group" aria-label={t("atlasPage.space.modeLabel")}>
            <button
              type="button"
              aria-pressed={mode() === "3d" ? "true" : "false"}
              onClick={() => setMode("3d")}
            >
              {t("atlasPage.space.mode3d")}
            </button>
            <button
              type="button"
              aria-pressed={mode() === "flat" ? "true" : "false"}
              onClick={() => setMode("flat")}
            >
              {t("atlasPage.space.modeFlat")}
            </button>
          </div>
          <button
            type="button"
            class="as-ghost"
            aria-pressed={motion() && !reducedMotion() ? "true" : "false"}
            disabled={reducedMotion()}
            title={reducedMotion() ? t("atlasPage.space.reducedTitle") : undefined}
            onClick={() => changeMotion((value) => !value)}
          >
            {reducedMotion()
              ? t("atlasPage.space.reducedMotion")
              : motion()
                ? t("atlasPage.space.motionOn")
                : t("atlasPage.space.motionOff")}
          </button>
          <button type="button" class="as-ghost" disabled={busy()} onClick={refreshView}>
            ↻ {t("atlasPage.refresh")}
          </button>
        </div>
      </header>

      <div class="as-tools">
        <form class="as-search" role="search" onSubmit={submitSearch}>
          <label class="as-sr" for="as-search-input">
            {t("atlasPage.space.searchLabel")}
          </label>
          <input
            id="as-search-input"
            type="search"
            value={queryInput()}
            placeholder={t("atlasPage.space.searchPlaceholder")}
            maxlength={120}
            onInput={(event) => setQueryInput(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && (queryInput() || searchActive())) {
                clearSearch();
              }
            }}
          />
          <button type="submit">{t("atlasPage.space.search")}</button>
          <Show when={searchActive() || queryInput()}>
            <button type="button" class="as-ghost" onClick={clearSearch}>
              {t("atlasPage.space.clearSearch")}
            </button>
          </Show>
        </form>
        <div class="as-filters" role="group" aria-label={t("atlasPage.space.filters")}>
          <button
            type="button"
            aria-pressed={noticeFilter() === "all" ? "true" : "false"}
            onClick={() => filterNotices("all")}
          >
            {t("atlasPage.space.filterAll")}
          </button>
          <For
            each={
              [
                ["decision", "atlasPage.notice.decision"],
                ["input", "atlasPage.notice.input"],
                ["incident", "atlasPage.notice.incident"],
              ] as const
            }
          >
            {([value, key]) => (
              <button
                type="button"
                aria-pressed={noticeFilter() === value ? "true" : "false"}
                onClick={() => filterNotices(value)}
              >
                {t(key)}
              </button>
            )}
          </For>
          <span class="as-count" role="status">
            {t("atlasPage.space.visibleCount", {
              visible: String(matchedCount()),
              loaded: String(graphCards().size),
            })}
          </span>
        </div>
      </div>

      <div class="as-statusrow">
        <span role="status" class="as-metrics">
          {canRead() ? metricsText() : t("atlasPage.space.readDenied")}
        </span>
        <Show when={searchActive()}>
          <span class="as-searchstate">
            {searchState().loading
              ? t("atlasPage.space.searching")
              : t("atlasPage.space.searchResult", {
                  count: String(searchState().total),
                  loaded: String(searchState().loaded),
                })}
          </span>
        </Show>
        <Show when={decisionState().truncated}>
          <span class="as-warn">
            {t("atlasPage.space.decisionsTruncated", { total: String(decisionState().total) })}
          </span>
        </Show>
        <Show when={decisionState().error}>
          <span class="as-warn" role="alert">
            {decisionState().error}
          </span>
        </Show>
        <Show when={!searchActive() && catalogState().nextCursor && catalogState().loaded < 400}>
          <button
            type="button"
            class="as-ghost"
            disabled={catalogState().loading}
            onClick={loadMore}
          >
            {t("atlasPage.space.loadMore", {
              loaded: String(catalogState().loaded),
              total: String(catalogState().total),
            })}
          </button>
        </Show>
        <Show when={searchActive() && searchState().nextCursor && searchState().loaded >= 400}>
          <span>{t("atlasPage.space.refineSearch")}</span>
        </Show>
        <Show when={searchActive() && searchState().nextCursor && searchState().loaded < 400}>
          <button
            type="button"
            class="as-ghost"
            disabled={searchState().loading}
            onClick={loadMore}
          >
            {t("atlasPage.space.loadMoreSearch")}
          </button>
        </Show>
        <Show when={catalogState().error && graphCards().size > 0}>
          <span class="as-warn" role="alert">
            {catalogState().error}
          </span>
        </Show>
        <Show when={searchState().error}>
          <span class="as-warn" role="alert">
            {searchState().error}
          </span>
        </Show>
      </div>

      <div class="as-body">
        <div
          class="as-stage"
          ref={(el) => {
            stage = el;
          }}
          data-mode={mode()}
        >
          <Show
            when={mode() === "3d"}
            fallback={
              <div class="as-flat" aria-label={t("atlasPage.space.flatLabel")}>
                <div class="as-flathead">
                  <h2>{t("atlasPage.space.flatTitle")}</h2>
                  <span>{t("atlasPage.space.flatHint")}</span>
                </div>
                <div class="as-flatlist" role="list">
                  <For each={orderedCards().slice(0, flatLimit())}>
                    {(card) => (
                      <button
                        type="button"
                        role="listitem"
                        class="as-row"
                        aria-pressed={selectedId() === card.id ? "true" : "false"}
                        data-dim={isDimmed(card) ? "true" : "false"}
                        data-node-id={card.id}
                        onClick={() => openNode(card.id)}
                      >
                        <span class="as-rowtag" data-notice={card.notice ?? "none"}>
                          {noticeLabel(card.notice)}
                        </span>
                        <span class="as-rowtitle">
                          {card.title}
                          <small>
                            {clusterId(card)} · {statusLabel(card.status)} ·{" "}
                            {priorityLabel(card.priority)}
                          </small>
                        </span>
                        <span class="as-rowarrow" aria-hidden="true">
                          ›
                        </span>
                      </button>
                    )}
                  </For>
                </div>
                <Show when={orderedCards().length > flatLimit()}>
                  <button
                    type="button"
                    class="as-ghost as-flatmore"
                    onClick={() => setFlatLimit((value) => value + 60)}
                  >
                    {t("atlasPage.space.showMore", {
                      shown: String(Math.min(flatLimit(), orderedCards().length)),
                      total: String(orderedCards().length),
                    })}
                  </button>
                </Show>
              </div>
            }
          >
            <div class="as-canvaswrap">
              <canvas
                ref={(element) => {
                  canvas = element;
                  scheduleDraw();
                }}
                class="as-canvas"
                tabindex="0"
                role="application"
                aria-label={t("atlasPage.space.canvasLabel")}
                aria-describedby="as-map-key"
                onWheel={onWheel}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onPointerLeave={onPointerLeave}
                onKeyDown={onKeyDown}
              />
              <div
                ref={(el) => {
                  focusBox = el;
                }}
                class="as-callout"
                role="status"
                aria-atomic="true"
              >
                <Show when={focusInfo()}>
                  {(info) => (
                    <div
                      class="as-calloutbody"
                      style={{
                        "--board-ink": `var(${clusterColorVars[info().index % clusterColorVars.length]})`,
                      }}
                    >
                      <div class="as-calloutkind">
                        <svg viewBox="-1.6 -1.6 3.2 3.2" aria-hidden="true">
                          <path d={marks[cardMark(info().card)]} />
                        </svg>
                        <strong>{info().kind}</strong>
                        <span>
                          {clusterCode(info().index)} · {info().board}
                        </span>
                      </div>
                      <b>{info().card.title}</b>
                      <span class="as-focusmeta">{info().meta}</span>
                      <Show when={info().relation}>
                        <div class="as-focusrel">{info().relation}</div>
                      </Show>
                      <small>
                        {info().comparison ||
                          (info().count === 0
                            ? t("atlasPage.space.noArrows")
                            : t("atlasPage.space.arrowCount", { count: String(info().count) }))}
                      </small>
                    </div>
                  )}
                </Show>
              </div>
            </div>
            <div class="as-orbitbar">
              <div class="as-stagehint" aria-hidden="true">
                {stageHint()}
              </div>

              <div class="as-stagecontrols" role="group" aria-label={t("atlasPage.space.camera")}>
                <button
                  type="button"
                  aria-label={t("atlasPage.space.zoomIn")}
                  onClick={() => {
                    cam.distance = clamp(cam.distance * 0.84, 240, 1500);
                    scheduleDraw();
                  }}
                >
                  ＋
                </button>
                <button
                  type="button"
                  aria-label={t("atlasPage.space.zoomOut")}
                  onClick={() => {
                    cam.distance = clamp(cam.distance / 0.84, 240, 1500);
                    scheduleDraw();
                  }}
                >
                  －
                </button>
                <button
                  type="button"
                  aria-label={t("atlasPage.space.recenter")}
                  onClick={resetCamera}
                >
                  ⌂
                </button>
                <Show when={pinnedId() || selectedId()}>
                  <button
                    type="button"
                    onClick={() => {
                      const target = pinnedId() ?? selectedId();
                      if (target) {
                        focusNode(target);
                      }
                    }}
                    aria-label={t("atlasPage.space.focusPinned")}
                  >
                    ◎
                  </button>
                </Show>
              </div>

              <div class="as-selector">
                <label for="as-node-select">{t("atlasPage.space.keyboardPick")}</label>
                <select
                  id="as-node-select"
                  aria-label={t("atlasPage.space.keyboardPick")}
                  value={selectedId() ?? ""}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    if (value) {
                      openNode(value);
                    }
                  }}
                >
                  <option value="">{t("atlasPage.space.keyboardPlaceholder")}</option>
                  <For each={orderedCards()}>
                    {(card) => (
                      <option value={card.id}>
                        {noticeLabel(card.notice)} · {truncate(card.title, 56)}
                      </option>
                    )}
                  </For>
                </select>
              </div>
            </div>
            <div id="as-map-key" class="as-legend" aria-label={t("atlasPage.space.legend")}>
              <div class="as-legendsection">
                <b>{t("atlasPage.space.legendNotices")}</b>
                <For each={shapeKeys}>
                  {(mark) => (
                    <span>
                      <svg aria-hidden="true" viewBox="-1.6 -1.6 3.2 3.2">
                        <path d={marks[mark]} />
                      </svg>
                      {t(`atlasPage.space.shapes.${mark}`)}
                    </span>
                  )}
                </For>
              </div>
              <div class="as-legendsection as-boards">
                <b>{t("atlasPage.space.clusters")}</b>
                <For each={layout().clusters}>
                  {(cluster, index) => (
                    <button
                      type="button"
                      class="as-cluster"
                      aria-pressed={clusterDim().has(cluster.id) ? "true" : "false"}
                      data-cluster-index={index()}
                      onClick={() => toggleCluster(cluster.id)}
                      title={t("atlasPage.space.clusterFilter", { cluster: cluster.id })}
                    >
                      <i data-cluster={index() % clusterColorVars.length} />
                      {clusterCode(index())} {truncate(cluster.id, 20)} · {cluster.count}
                    </button>
                  )}
                </For>
              </div>
              <div class="as-gravity">
                {t("atlasPage.space.gravityText")}{" "}
                <Show when={selectedId() || pinnedId()}>{t("atlasPage.space.compareHint")}</Show>
              </div>
            </div>
          </Show>

          <Show when={trail().length > 0}>
            <nav class="as-path" aria-label={t("atlasPage.space.path")}>
              <button type="button" class="as-back" onClick={goBack}>
                ← {t("atlasPage.space.back")}
              </button>
              <div class="as-pathchips">
                <button type="button" onClick={closeDetail}>
                  {t("atlasPage.space.room")}
                </button>
                <For each={trail()}>
                  {(step, index) => (
                    <>
                      <span aria-hidden="true">›</span>
                      <Show when={step.via}>
                        {(via) => <em>{relationLabel(via().kind, via().outgoing)}</em>}
                      </Show>
                      <button
                        type="button"
                        aria-current={index() === trail().length - 1 ? "true" : undefined}
                        onClick={() => jumpToStep(index())}
                      >
                        {truncate(step.title, 40)}
                      </button>
                    </>
                  )}
                </For>
              </div>
              <small class="as-why">{whyText()}</small>
              <div class="as-pathactions">
                <button
                  type="button"
                  aria-pressed={pinnedId() === selectedId() ? "true" : "false"}
                  onClick={() =>
                    changePinnedId((value) => (value === selectedId() ? undefined : selectedId()))
                  }
                >
                  {pinnedId() === selectedId()
                    ? t("atlasPage.space.unpin")
                    : t("atlasPage.space.pin")}
                </button>
              </div>
            </nav>
          </Show>
        </div>

        <aside class="as-inspector" aria-label={t("atlasPage.space.inspector")} aria-live="polite">
          <Show when={outcomeAt()}>
            {(current) => (
              <div
                class="as-outcome"
                ref={(element) => {
                  requestAnimationFrame(() => {
                    if (element.isConnected && props.active !== false) {
                      element.scrollIntoView?.({ block: "nearest" });
                    }
                  });
                }}
                role="status"
                aria-live="polite"
                data-tone={current().tone}
                data-verified={current().verified ? "true" : "false"}
              >
                <strong>
                  {current().tone === "ok"
                    ? t("atlasPage.space.outcomeOk")
                    : current().tone === "partial"
                      ? t("atlasPage.space.outcomePartial")
                      : t("atlasPage.space.outcomeError")}
                </strong>
                <span>
                  {current().text}
                  <Show when={current().answer}> · „{current().answer}“</Show>
                </span>
                <Show when={current().fresh}>
                  <small>{current().fresh}</small>
                </Show>
              </div>
            )}
          </Show>
          <Show
            when={selectedId()}
            fallback={
              <div class="as-empty">
                <Show when={mode() === "3d" && !searchActive() && entries().length > 0}>
                  <aside class="as-entries" aria-label={t("atlasPage.space.entries")}>
                    <div class="as-entrieshead">
                      <b>{t("atlasPage.space.entriesTitle")}</b>
                      <small>
                        {t("atlasPage.space.entriesHint", {
                          total: String(decisionState().total),
                        })}
                      </small>
                    </div>
                    <For each={entries()}>
                      {(entry) => (
                        <button
                          type="button"
                          class="as-entry"
                          data-node-id={entry.card.id}
                          onClick={() => openNode(entry.card.id)}
                        >
                          <span class="as-rowtag" data-notice={entry.card.notice ?? "none"}>
                            {noticeLabel(entry.card.notice)}
                          </span>
                          <span>{entry.question}</span>
                          <small>{clusterId(entry.card)}</small>
                        </button>
                      )}
                    </For>
                  </aside>
                </Show>

                <h2>{t("atlasPage.space.inspector")}</h2>
                <p>{t("atlasPage.space.emptyHint")}</p>
                <p class="as-small">{t("atlasPage.space.emptyHint2")}</p>
              </div>
            }
          >
            <Show when={detailLoading() && !detail()}>
              <p class="as-loading" role="status">
                {t("atlasPage.space.detailLoading")}
              </p>
            </Show>
            <Show when={detailError()}>
              <div class="as-inspectorerror" role="alert">
                <p>{detailError()}</p>
                <button
                  type="button"
                  onClick={() => {
                    const id = selectedId();
                    if (id) {
                      void loadDetail(id);
                    }
                  }}
                >
                  ↻ {t("atlasPage.retry")}
                </button>
              </div>
            </Show>
            <Show when={detail()}>
              {(current) => (
                <article class="as-card" data-detail-id={current().id}>
                  <header class="as-cardhead">
                    <div class="as-badges">
                      <span class="as-rowtag" data-notice={current().notice ?? "none"}>
                        {noticeLabel(current().notice)}
                      </span>
                      <span class="as-chip">{statusLabel(current().status)}</span>
                      <span class="as-chip">{priorityLabel(current().priority)}</span>
                      <span class="as-chip">{clusterId(current())}</span>
                    </div>
                    <h2>{current().title}</h2>
                    <div class="as-cardactions">
                      <button
                        type="button"
                        aria-pressed={pinnedId() === current().id ? "true" : "false"}
                        onClick={() =>
                          changePinnedId((value) =>
                            value === current().id ? undefined : current().id,
                          )
                        }
                      >
                        {pinnedId() === current().id
                          ? t("atlasPage.space.unpin")
                          : t("atlasPage.space.pin")}
                      </button>
                      <button type="button" onClick={closeDetail}>
                        {t("atlasPage.space.close")}
                      </button>
                    </div>
                  </header>

                  <section class="as-block as-question">
                    <h3>{t("atlasPage.space.question")}</h3>
                    <p>
                      {current().ask ??
                        (current().askKind
                          ? t(`atlasPage.space.askKind.${current().askKind}`)
                          : t("atlasPage.space.noAsk"))}
                    </p>
                    <Show when={current().ask && current().askKind}>
                      <small>{t(`atlasPage.space.askKind.${current().askKind}`)}</small>
                    </Show>
                  </section>

                  <section class="as-block">
                    <h3>{t("atlasPage.space.text")}</h3>
                    <p class="as-notes">
                      {current().notes?.trim() ? current().notes : t("atlasPage.space.noNotes")}
                    </p>
                  </section>

                  <dl class="as-meta">
                    <div>
                      <dt>{t("atlasPage.owner")}</dt>
                      <dd>{current().agentId ?? t("atlasPage.space.unassigned")}</dd>
                    </div>
                    <div>
                      <dt>{t("atlasPage.updated")}</dt>
                      <dd>{formatTime(current().updatedAt)}</dd>
                    </div>
                    <div>
                      <dt>{t("atlasPage.board")}</dt>
                      <dd>{clusterId(current())}</dd>
                    </div>
                    <div>
                      <dt>{t("atlasPage.proof")}</dt>
                      <dd>
                        {current().lastProof
                          ? `${current().lastProof!.status}${
                              current().lastProof!.label ? ` · ${current().lastProof!.label}` : ""
                            } · ${formatTime(current().lastProof!.createdAt)}`
                          : (current().lastProofStatus ?? t("atlasPage.space.noProof"))}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("atlasPage.artifacts")}</dt>
                      <dd>{current().artifactCount}</dd>
                    </div>
                    <div>
                      <dt>{t("atlasPage.space.reviews")}</dt>
                      <dd>
                        {current().openReviewDocumentIds.length
                          ? current().openReviewDocumentIds.join(", ")
                          : t("atlasPage.space.none")}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("atlasPage.space.claimed")}</dt>
                      <dd>
                        {current().claimed ? t("atlasPage.space.yes") : t("atlasPage.space.no")}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("atlasPage.space.linksTruncated")}</dt>
                      <dd>
                        {current().linksTruncated
                          ? t("atlasPage.space.yes")
                          : t("atlasPage.space.no")}
                      </dd>
                    </div>
                  </dl>

                  <section class="as-block">
                    <h3>{t("atlasPage.space.evidence")}</h3>
                    <Show
                      when={linkRows().length > 0}
                      fallback={<p>{t("atlasPage.space.noLinks")}</p>}
                    >
                      <ul class="as-links">
                        <For each={linkRows()}>
                          {(row) => (
                            <li>
                              <span class="as-linklabel">{row.label}</span>
                              <Show when={row.targetId} fallback={<span>{row.title}</span>}>
                                {(target) => (
                                  <button
                                    type="button"
                                    class="as-linkbtn"
                                    onClick={() => openLinkedCard(target(), row.title, row.raw)}
                                  >
                                    {row.title} ›
                                  </button>
                                )}
                              </Show>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                    <Show when={current().sessionKey}>
                      <p class="as-small">
                        {t("atlasPage.space.sessionRef")}: {truncate(current().sessionKey!, 64)}
                      </p>
                    </Show>
                  </section>

                  <Show when={directNeighbors().length > 0}>
                    <section class="as-block">
                      <h3>{t("atlasPage.space.connections")}</h3>
                      <ul class="as-links">
                        <For each={directNeighbors()}>
                          {(item) => (
                            <li>
                              <span class="as-linklabel">
                                {item.outgoing ? "→" : "←"} {relationLabel(item.edge.kind)}
                              </span>
                              <button
                                type="button"
                                class="as-linkbtn"
                                onClick={() =>
                                  openNode(item.otherId, {
                                    via: {
                                      kind: item.edge.kind,
                                      outgoing: item.outgoing,
                                      fromTitle: current().title,
                                    },
                                  })
                                }
                              >
                                {item.title} ›
                              </button>
                            </li>
                          )}
                        </For>
                      </ul>
                    </section>
                  </Show>

                  <section class="as-block as-consequences">
                    <h3>{t("atlasPage.space.consequences")}</h3>
                    <Show
                      when={current().decision}
                      fallback={
                        <p>
                          {t("atlasPage.space.noAction")}{" "}
                          {current().notice ? t(`atlasPage.next.${current().notice}`) : ""}
                        </p>
                      }
                    >
                      <ol>
                        <li>{t("atlasPage.space.consequence1")}</li>
                        <li>{t("atlasPage.space.consequence2")}</li>
                        <li>{t("atlasPage.space.consequence3")}</li>
                      </ol>
                    </Show>
                  </section>

                  <Show when={current().decision}>
                    <section
                      class="as-block as-decision"
                      aria-label={t("atlasPage.space.decision")}
                    >
                      <h3>{t("atlasPage.space.decision")}</h3>
                      <Show
                        when={eligibility().eligible}
                        fallback={
                          <p class="as-blocked" role="status">
                            {eligibility().reason}
                          </p>
                        }
                      >
                        <Show when={decisionOptions().length > 0}>
                          <p class="as-small">
                            {current().choices.structured
                              ? t("atlasPage.space.structuredOptions")
                              : t("atlasPage.space.markdownOptions")}
                          </p>
                          <div
                            class="as-options"
                            role="radiogroup"
                            aria-label={t("atlasPage.space.options")}
                          >
                            <For each={decisionOptions()}>
                              {(option) => (
                                <label
                                  class="as-option"
                                  data-selected={pickedOption() === option.label ? "true" : "false"}
                                >
                                  <input
                                    type="radio"
                                    name={`as-decision-${current().id}`}
                                    value={option.label}
                                    checked={pickedOption() === option.label}
                                    disabled={busy() || confirmOpen()}
                                    onChange={() => setPickedOption(option.label)}
                                  />
                                  <span>
                                    <b>{option.label}</b>
                                    <Show when={option.recommended}>
                                      <em> · {t("atlasPage.space.recommended")}</em>
                                    </Show>
                                    <Show when={option.description}>
                                      <small>{option.description}</small>
                                    </Show>
                                  </span>
                                </label>
                              )}
                            </For>
                          </div>
                        </Show>
                        <Show when={decisionOptions().length === 0}>
                          <label class="as-freeanswer" for="as-free-answer">
                            {t("atlasPage.space.freeAnswer")}
                          </label>
                          <textarea
                            id="as-free-answer"
                            rows="2"
                            maxlength={400}
                            value={customAnswer()}
                            disabled={busy() || confirmOpen()}
                            onInput={(event) => setCustomAnswer(event.currentTarget.value)}
                            placeholder={t("atlasPage.space.freeAnswerPlaceholder")}
                          />
                        </Show>

                        <Show when={!confirmOpen()}>
                          <button
                            type="button"
                            class="as-primary"
                            disabled={busy() || !currentAnswer()}
                            onClick={reviewDecision}
                          >
                            {t("atlasPage.space.reviewDecision")}
                          </button>
                          <p class="as-small">{t("atlasPage.space.reviewHint")}</p>
                        </Show>

                        <Show when={confirmOpen()}>
                          <div
                            class="as-confirm"
                            role="group"
                            aria-label={t("atlasPage.space.confirmTitle")}
                          >
                            <p>
                              <b>{t("atlasPage.space.confirmTitle")}</b> {currentAnswer()}
                            </p>
                            <ul>
                              <li>
                                {t("atlasPage.space.confirmStep1", {
                                  answer: currentAnswer(),
                                  time: formatTime(current().updatedAt),
                                })}
                              </li>
                              <li>{t("atlasPage.space.confirmStep2")}</li>
                              <li>{t("atlasPage.space.confirmStep3")}</li>
                            </ul>
                            <p class="as-small">{t("atlasPage.space.confirmHint")}</p>
                            <div class="as-confirmactions">
                              <button
                                type="button"
                                class="as-ghost"
                                disabled={busy()}
                                onClick={() => setReviewed(undefined)}
                              >
                                {t("atlasPage.space.cancel")}
                              </button>
                              <button
                                type="button"
                                class="as-primary as-danger"
                                disabled={busy()}
                                onClick={() => void confirmDecision()}
                              >
                                {busy()
                                  ? t("atlasPage.space.saving")
                                  : t("atlasPage.space.confirmNow")}
                              </button>
                            </div>
                          </div>
                        </Show>
                      </Show>
                    </section>
                  </Show>
                </article>
              )}
            </Show>
          </Show>
        </aside>
      </div>
    </section>
  );
}
