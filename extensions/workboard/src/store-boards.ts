import type {
  WorkboardBoardMetadata,
  WorkboardBoardSummary,
  WorkboardCard,
  WorkboardCardCursor,
  WorkboardCardDetailResult,
  WorkboardDecisionListResult,
  WorkboardDecisionOption,
  WorkboardCardSummary,
  WorkboardCardSummaryPage,
  WorkboardChange,
  WorkboardClassification,
  WorkboardListResult,
  WorkboardSessionPlacement,
  WorkboardSessionsBoard,
  WorkboardSessionsBoardSpec,
} from "@openclaw/workboard-contract";
import {
  resolveWorkboardCardNotice,
  resolveWorkboardDecisionChoices,
  WORKBOARD_DECISION_LABEL,
  WORKBOARD_STATUSES,
} from "@openclaw/workboard-contract";
import { redactClaimToken } from "./card-redaction.js";
import {
  normalizeWorkboardClassifications,
  seedWorkboardClassifications,
} from "./classification-palette.js";
import type {
  PersistedWorkboardAttachment,
  PersistedWorkboardBoard,
  WorkboardCardStore,
  WorkboardCardDetailRecord,
  WorkboardCardSummaryRecord,
  WorkboardKeyedStore,
  WorkboardSessionPlacementWrite,
  WorkboardSessionsBoardStore,
  WorkboardSubscriptionStore,
  WorkboardWriteAuthority,
} from "./persistence-types.js";
import { sessionReferenceKeys, type SessionReferenceEdits } from "./sessions-board-references.js";
import { normalizeBoardMetadata } from "./store-board-normalizers.js";
import { compareCards } from "./store-card-helpers.js";
import { MAX_WORKBOARD_CLASSIFICATIONS } from "./store-constants.js";
import type { WorkboardBoardInput, WorkboardListOptions } from "./store-inputs.js";
import { normalizeBoardId, normalizeBoardIdRequired } from "./store-normalizers.js";
import { readCards } from "./store-read.js";
import { WorkboardStoreRuntime } from "./store-runtime.js";

const CARD_LIST_CACHE_LIMIT = 64;

function summaryHasDecision(
  record: Pick<WorkboardCardSummaryRecord, "status" | "labels" | "archived">,
): boolean {
  return (
    !record.archived &&
    record.status === "blocked" &&
    record.labels.some((label) => label.trim().toLowerCase() === WORKBOARD_DECISION_LABEL)
  );
}

function presentCardSummary(record: WorkboardCardSummaryRecord): WorkboardCardSummary {
  const notice = resolveWorkboardCardNotice(record);
  return {
    id: record.id,
    title: record.title,
    status: record.status,
    priority: record.priority,
    labels: record.labels,
    boardId: record.boardId,
    ...(record.agentId === undefined ? {} : { agentId: record.agentId }),
    position: record.position,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    archived: record.archived,
    decision: summaryHasDecision(record),
    ...(record.askKind === undefined ? {} : { askKind: record.askKind }),
    ...(record.lastProofStatus === undefined ? {} : { lastProofStatus: record.lastProofStatus }),
    ...(notice === undefined ? {} : { notice }),
  };
}

function presentDecisionChoices(record: {
  notes?: string;
  decisionOptions?: WorkboardDecisionOption[];
}) {
  return resolveWorkboardDecisionChoices({
    ...(record.notes === undefined ? {} : { notes: record.notes }),
    ...(record.decisionOptions === undefined
      ? {}
      : { metadata: { automation: { decisionOptions: record.decisionOptions } } }),
  });
}

function emptyBoardSummary(id: string): WorkboardBoardSummary {
  return { id, total: 0, active: 0, archived: 0, byStatus: {} };
}

export class WorkboardBoardNotEmptyError extends Error {
  constructor() {
    super("board still has cards; archive it or move/delete the cards first.");
    this.name = "WorkboardBoardNotEmptyError";
  }
}

export class WorkboardBoardStore extends WorkboardStoreRuntime {
  protected readonly store: WorkboardCardStore;
  protected readonly boardStore: WorkboardKeyedStore<PersistedWorkboardBoard>;
  protected readonly subscriptionStore: WorkboardSubscriptionStore;
  protected readonly attachmentStore: WorkboardKeyedStore<PersistedWorkboardAttachment>;
  private readonly sessionsBoardStore: WorkboardSessionsBoardStore;
  private readonly limitProvider: () => number;

  constructor(
    store: WorkboardCardStore,
    stores: {
      boards: WorkboardKeyedStore<PersistedWorkboardBoard>;
      sessionsBoard: WorkboardSessionsBoardStore;
      subscriptions: WorkboardSubscriptionStore;
      attachments: WorkboardKeyedStore<PersistedWorkboardAttachment>;
      ready?: Promise<void>;
      close?: () => void | Promise<void>;
      runWithWriteAuthority?: WorkboardWriteAuthority;
      readWriteToken?: () => string | undefined;
      /** Reads the board's classification limit from live plugin config; defaults to 10. */
      classificationLimit?: () => number;
    },
  ) {
    super(stores.close, stores.ready, stores.runWithWriteAuthority, stores.readWriteToken);
    this.limitProvider = stores.classificationLimit ?? (() => MAX_WORKBOARD_CLASSIFICATIONS);
    this.store = this.trackCardStore(store);
    this.boardStore = this.track(stores.boards, { sessions: true });
    this.sessionsBoardStore = stores.sessionsBoard;
    this.subscriptionStore = {
      ...this.track(stores.subscriptions, { notifyChanges: false }),
      entries: (options) => this.runOperation(() => stores.subscriptions.entries(options)),
    };
    this.attachmentStore = {
      ...this.track(stores.attachments, { notifyChanges: false }),
      delete: (key) => this.trackMutation(() => stores.attachments.delete(key)),
    };
  }

  /** Effective palette slot limit; provider-backed so a config change needs no restart. */
  protected get classificationsLimit(): number {
    return this.limitProvider();
  }

  /** Fold the effective slot limit into a palette-gate params object. */
  protected withSlotLimit<T extends object>(params: T): T & { maxClassifications: number } {
    return { ...params, maxClassifications: this.classificationsLimit };
  }

  async list(options: WorkboardListOptions = {}): Promise<WorkboardCard[]> {
    const boardId = normalizeBoardId(options.boardId);
    return readCards(this.store, boardId === undefined ? undefined : { kind: "board", boardId });
  }

  /** Scheduling and lifecycle reads need card state, not activity children such as events. */
  listOverview(options: WorkboardListOptions = {}): Promise<WorkboardCard[]> {
    const boardId = normalizeBoardId(options.boardId);
    return readCards(this.store, {
      kind: "overview",
      ...(boardId === undefined ? {} : { boardId }),
    });
  }

  listCards(
    board: unknown,
    sessionKey?: string,
    after?: WorkboardCardCursor,
  ): Promise<
    WorkboardListResult & {
      boards: WorkboardBoardSummary[];
      revision: WorkboardChange & { boardId?: string; sessionKey?: string };
    }
  > {
    return this.runOperation(() => {
      const boardId = normalizeBoardId(board);
      const writeToken = this.refreshWriteReceipt();
      const revision = this.cardsRevision;
      const cacheKey =
        after === undefined ? JSON.stringify([boardId ?? null, sessionKey ?? null]) : undefined;
      const cached = cacheKey === undefined ? undefined : this.cardLists.get(cacheKey);
      if (cached) {
        return cached;
      }
      const pending: ReturnType<WorkboardBoardStore["listCards"]> = Promise.all([
        this.store.entries({ kind: "page", boardId, sessionKey, after, limit: 101 }),
        this.listBoards(),
      ])
        .then(([entries, { boards }]) => {
          const cards = entries.slice(0, 100).map(({ value }) => value.card);
          const last = cards.at(-1);
          const result = {
            cards: cards.toSorted(compareCards).map(redactClaimToken),
            ...(entries.length > 100 && last
              ? { nextCursor: { position: last.position, createdAt: last.createdAt, id: last.id } }
              : {}),
            boards,
            statuses: WORKBOARD_STATUSES,
            revision: {
              ...revision,
              ...(boardId === undefined ? {} : { boardId }),
              ...(sessionKey === undefined ? {} : { sessionKey }),
            },
          };
          return result;
        })
        .catch((error: unknown) => {
          if (cacheKey !== undefined) {
            this.cardLists.delete(cacheKey);
          }
          throw error;
        });
      if (writeToken !== undefined && cacheKey !== undefined) {
        if (this.cardLists.size >= CARD_LIST_CACHE_LIMIT) {
          const oldest = this.cardLists.keys().next().value;
          if (oldest !== undefined) {
            this.cardLists.delete(oldest);
          }
        }
        this.cardLists.set(cacheKey, pending);
      }
      return pending;
    });
  }

  async listCardSummaries(options: {
    boardId?: unknown;
    query?: string;
    after?: WorkboardCardCursor;
    limit: number;
  }): Promise<WorkboardCardSummaryPage> {
    return await this.runOperation(async () => {
      this.refreshWriteReceipt();
      const boardId = normalizeBoardId(options.boardId);
      const record = await this.store.listCardSummaries({
        ...(boardId === undefined ? {} : { boardId }),
        ...(options.query ? { query: options.query } : {}),
        ...(options.after === undefined ? {} : { after: options.after }),
        limit: options.limit,
      });
      const last = record.items.at(-1);
      return {
        cards: record.items.map((item) => ({
          ...presentCardSummary(item),
          ...(item.createdByCardId === undefined ? {} : { createdByCardId: item.createdByCardId }),
          links: item.links,
          linksTruncated: item.linksTruncated,
        })),
        ...(record.hasMore && last
          ? {
              nextCursor: {
                position: last.position,
                createdAt: last.createdAt,
                id: last.id,
              },
            }
          : {}),
        total: record.total,
        revision: { ...this.cardsRevision, ...(boardId === undefined ? {} : { boardId }) },
      };
    });
  }

  async listDecisionOffers(limit: number): Promise<WorkboardDecisionListResult> {
    return await this.runOperation(async () => {
      this.refreshWriteReceipt();
      const result = await this.store.listDecisionCandidates(limit);
      return {
        cards: result.items.map((record) => ({
          ...presentCardSummary(record),
          choices: presentDecisionChoices(record),
        })),
        total: result.total,
        truncated: result.total > result.items.length,
        revision: { ...this.cardsRevision },
      };
    });
  }

  async cardDetail(id: string): Promise<WorkboardCardDetailResult | undefined> {
    return await this.runOperation(async () => {
      this.refreshWriteReceipt();
      const record: WorkboardCardDetailRecord | undefined = await this.store.getCardDetail(id);
      if (!record) {
        return undefined;
      }
      return {
        card: {
          ...presentCardSummary(record),
          ...(record.notes === undefined ? {} : { notes: record.notes }),
          ...(record.ask === undefined ? {} : { ask: record.ask }),
          ...(record.sessionKey === undefined ? {} : { sessionKey: record.sessionKey }),
          claimed: record.claimed,
          links: record.links,
          linksTruncated: record.linksTruncated,
          ...(record.lastProof === undefined ? {} : { lastProof: record.lastProof }),
          artifactCount: record.artifactCount,
          ...(record.createdByCardId === undefined
            ? {}
            : { createdByCardId: record.createdByCardId }),
          ...(record.interactionSessionKey === undefined
            ? {}
            : { interactionSessionKey: record.interactionSessionKey }),
          openReviewDocumentIds: record.openReviewDocumentIds,
          choices: presentDecisionChoices(record),
        },
        revision: { ...this.cardsRevision },
      };
    });
  }

  listBoards(): Promise<{ boards: WorkboardBoardSummary[] }> {
    return this.runOperation(() => {
      const writeToken = this.refreshWriteReceipt();
      if (this.boardList) {
        return this.boardList;
      }
      const pending = this.readBoardSummaries().catch((error: unknown) => {
        if (this.boardList === pending) {
          this.boardList = undefined;
        }
        throw error;
      });
      if (writeToken !== undefined) {
        this.boardList = pending;
      }
      return pending;
    });
  }

  private async readBoardSummaries(): Promise<{ boards: WorkboardBoardSummary[] }> {
    const boards = new Map<string, WorkboardBoardSummary>();
    for (const entry of await this.boardStore.entries()) {
      const { createdAt: _createdAt, archivedAt, ...board } = entry.value.board;
      boards.set(board.id, {
        ...board,
        total: 0,
        active: 0,
        archived: 0,
        byStatus: {},
        ...(archivedAt ? { archivedAt } : {}),
      });
    }
    const cardAggregates = await this.store.listBoardAggregates();
    for (const aggregate of cardAggregates) {
      const boardId = aggregate.boardId;
      const summary = boards.get(boardId) ?? emptyBoardSummary(boardId);
      summary.total += aggregate.total;
      summary.archived += aggregate.archived;
      summary.active += aggregate.total - aggregate.archived;
      summary.byStatus[aggregate.status] =
        (summary.byStatus[aggregate.status] ?? 0) + aggregate.total;
      summary.updatedAt = Math.max(summary.updatedAt ?? 0, aggregate.updatedAt);
      boards.set(boardId, summary);
    }
    const limit = this.classificationsLimit;
    for (const summary of boards.values()) {
      summary.classificationsLimit = limit;
    }
    return {
      boards: [...boards.values()].toSorted((a, b) =>
        a.id === "default" ? -1 : b.id === "default" ? 1 : a.id.localeCompare(b.id),
      ),
    };
  }

  async upsertBoard(
    input: WorkboardBoardInput,
    checkNewReferences?: (keys: readonly string[]) => Promise<void>,
  ): Promise<WorkboardBoardMetadata> {
    return await this.enqueueMutation(async () => {
      const id = normalizeBoardIdRequired(input.id);
      const existing = await this.boardStore.lookup(id);
      const board = normalizeBoardMetadata({ ...input, id }, existing?.board);
      if (!existing && checkNewReferences) {
        const keys = sessionReferenceKeys(board);
        if (keys.length) {
          await checkNewReferences(keys);
        }
      }
      await this.boardStore.register(id, { version: 1, board });
      return board.kind === "sessions" ? await this.getSessionsBoard(id) : board;
    });
  }

  /** The board's stored palette; empty while the board is unseeded. Reading never seeds. */
  async readClassifications(boardId: unknown): Promise<WorkboardClassification[]> {
    const id = normalizeBoardIdRequired(boardId);
    return (await this.boardStore.lookup(id))?.board.classifications ?? [];
  }

  /** Seeds an unseeded board's palette from its cards; a seeded board is returned unchanged. */
  seedClassifications(boardId: unknown): Promise<WorkboardClassification[]> {
    return this.enqueueMutation(() =>
      this.seedClassificationsDirect(normalizeBoardIdRequired(boardId)),
    );
  }

  protected async seedClassificationsDirect(
    boardId: string,
    boardCards?: readonly WorkboardCard[],
  ): Promise<WorkboardClassification[]> {
    const existing = (await this.boardStore.lookup(boardId))?.board;
    if (existing?.classifications) {
      return existing.classifications;
    }
    if (existing?.kind === "sessions") {
      // Card writes there fail at insert; leave the Sessions board record untouched.
      return [];
    }
    const seeded = seedWorkboardClassifications(
      boardCards ?? (await this.list({ boardId })),
      this.classificationsLimit,
    );
    await this.writeClassificationsDirect(boardId, seeded);
    return seeded;
  }

  /**
   * Operator-facing palette write: replaces the board's whole classification list,
   * the counterpart of the label editor. Card-driven writes still go through the
   * per-card gate, so a palette edit never rewrites a card's labels; entries whose
   * cards keep a stale name stand as plain chips, as after a `replaces` overwrite.
   * A Sessions board has no palette to edit and is refused.
   */
  async setClassifications(
    boardId: unknown,
    classifications: unknown,
  ): Promise<WorkboardClassification[]> {
    return await this.enqueueMutation(async () => {
      const id = normalizeBoardIdRequired(boardId);
      const existing = (await this.boardStore.lookup(id))?.board;
      if (existing?.kind === "sessions") {
        throw new Error(`board "${id}" is a Sessions board and keeps no classification palette.`);
      }
      // A palette already larger than the limit stays editable: the ceiling never drops
      // below the stored size, so renames/recolours/reorders/removals still save; growth
      // is refused by the per-card gate, not here.
      const ceiling = Math.max(this.classificationsLimit, existing?.classifications?.length ?? 0);
      const palette = normalizeWorkboardClassifications(classifications, ceiling);
      await this.writeClassificationsDirect(id, palette);
      return palette;
    });
  }

  /** The palette's only writer; it shares the board record with metadata upserts. */
  protected async writeClassificationsDirect(
    boardId: string,
    classifications: readonly WorkboardClassification[],
  ): Promise<void> {
    const existing = (await this.boardStore.lookup(boardId))?.board;
    const ceiling = Math.max(this.classificationsLimit, existing?.classifications?.length ?? 0);
    const board = {
      ...normalizeBoardMetadata({ id: boardId }, existing),
      classifications: normalizeWorkboardClassifications(classifications, ceiling),
    };
    await this.boardStore.register(boardId, { version: 1, board });
  }

  getSessionsBoard(boardId: string): Promise<WorkboardSessionsBoard> {
    return this.runOperation(() => this.sessionsBoardStore.get(normalizeBoardIdRequired(boardId)));
  }

  updateSessionsBoard(
    boardId: string,
    patch: unknown,
    assertCurrent?: () => void,
    referenceEdits?: SessionReferenceEdits,
  ): Promise<WorkboardSessionsBoard> {
    return this.enqueueMutation(
      () =>
        this.trackMutation(
          () =>
            this.sessionsBoardStore.update(
              normalizeBoardIdRequired(boardId),
              patch,
              referenceEdits,
            ),
          () => true,
          true,
        ),
      assertCurrent,
    );
  }

  listSessionPlacements(boardId: string): Promise<WorkboardSessionPlacement[]> {
    return this.runOperation(() =>
      this.sessionsBoardStore.listPlacements(normalizeBoardIdRequired(boardId)),
    );
  }

  repairSessionPlacements(): Promise<{ placements: number; boards: number }> {
    return this.enqueueMutation(() =>
      this.trackMutation(
        () => this.sessionsBoardStore.repairPlacements(),
        (result) => result.placements > 0 || result.boards > 0,
        true,
      ),
    );
  }

  writeSessionPlacement(
    boardId: string,
    placement: WorkboardSessionPlacementWrite,
    options: { expectedSpec: WorkboardSessionsBoardSpec; assertCurrent?: () => void },
  ): Promise<boolean> {
    return this.enqueueMutation(
      () =>
        this.trackMutation(
          () =>
            this.sessionsBoardStore.writePlacement(
              normalizeBoardIdRequired(boardId),
              placement,
              options.expectedSpec,
            ),
          Boolean,
          true,
        ),
      options.assertCurrent,
    );
  }

  async assertCardsBoard(boardId: string): Promise<void> {
    if (
      (await this.boardStore.lookup(normalizeBoardIdRequired(boardId)))?.board.kind === "sessions"
    ) {
      throw new Error("Sessions boards do not hold cards");
    }
  }

  async archiveBoard(id: unknown, archived: unknown = true): Promise<WorkboardBoardMetadata> {
    return await this.upsertBoard({ id, archived });
  }

  async deleteBoard(id: unknown): Promise<{ deleted: boolean }> {
    return await this.enqueueMutation(async () => {
      const boardId = normalizeBoardIdRequired(id);
      if (await this.store.hasCards(boardId)) {
        throw new WorkboardBoardNotEmptyError();
      }
      for (const entry of await this.subscriptionStore.entries({ boardId })) {
        await this.subscriptionStore.delete(entry.key);
      }
      return { deleted: await this.boardStore.delete(boardId) };
    });
  }
}
