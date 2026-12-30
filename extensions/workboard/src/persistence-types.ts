import type {
  WorkboardAttachment,
  WorkboardBoardMetadata,
  WorkboardCard,
  WorkboardCardCursor,
  WorkboardDecisionOption,
  WorkboardLinkType,
  WorkboardNotificationSubscription,
  WorkboardOperatorAskKind,
  WorkboardProofStatus,
  WorkboardSessionPlacement,
  WorkboardSessionsBoard,
  WorkboardSessionsBoardSpec,
} from "@openclaw/workboard-contract";

export const SESSION_REFERENCE_FIELDS = ["includeSessionKeys", "hiddenSessionKeys"] as const;
export type SessionReferenceEdits = {
  added: readonly string[];
  removable: Partial<Record<(typeof SESSION_REFERENCE_FIELDS)[number], readonly string[]>>;
};

export type WorkboardWriteAuthority = <T>(
  assertCurrent: () => void,
  run: () => Promise<T>,
) => Promise<T>;

export type PersistedWorkboardCard = {
  version: 1;
  card: WorkboardCard;
};

export type PersistedWorkboardBoard = {
  version: 1;
  board: WorkboardBoardMetadata;
};

export type PersistedWorkboardNotificationSubscription = {
  version: 1;
  subscription: WorkboardNotificationSubscription;
};

export type PersistedWorkboardAttachment = {
  version: 1;
  attachment: WorkboardAttachment;
  contentBase64: string;
};

export type WorkboardKeyedStore<T = PersistedWorkboardCard> = {
  register(key: string, value: T): Promise<void>;
  lookup(key: string): Promise<T | undefined>;
  delete(key: string): Promise<boolean>;
  entries(): Promise<Array<{ key: string; value: T }>>;
};

export type WorkboardSessionPlacementWrite = WorkboardSessionPlacement & {
  source: "operator";
  expectedUpdatedAt?: number;
};

export type WorkboardSessionsBoardStore = {
  get(boardId: string): Promise<WorkboardSessionsBoard>;
  update(
    boardId: string,
    patch: unknown,
    referenceEdits?: SessionReferenceEdits,
  ): Promise<WorkboardSessionsBoard>;
  listPlacements(boardId: string): Promise<WorkboardSessionPlacement[]>;
  repairPlacements(): Promise<{ placements: number; boards: number }>;
  writePlacement(
    boardId: string,
    placement: WorkboardSessionPlacementWrite,
    expectedSpec: WorkboardSessionsBoardSpec,
  ): Promise<boolean>;
};

export type WorkboardSubscriptionStore = Omit<
  WorkboardKeyedStore<PersistedWorkboardNotificationSubscription>,
  "entries"
> & {
  entries(options?: {
    boardId?: string;
    cardId?: string;
  }): Promise<Array<{ key: string; value: PersistedWorkboardNotificationSubscription }>>;
};

type WorkboardBoardCardAggregate = {
  boardId: string;
  status: WorkboardCard["status"];
  total: number;
  archived: number;
  updatedAt: number;
};

export type WorkboardCardStatsAggregate = {
  status: WorkboardCard["status"];
  agentId: string | undefined;
  total: number;
  archived: number;
  updatedAt: number;
  oldestReadyAt: number | undefined;
};

export type WorkboardOwnerSlot = { ownerId: string; now: number; limit: number };

export type WorkboardOwnerClaimResult =
  | "updated"
  | "conflict"
  /** Refused: the owner holds `count` slots and `limit` is the ceiling applied to this claim. */
  | { ownerBusy: { count: number; limit: number } };

export type WorkboardCardReadScope =
  | {
      kind: "page";
      boardId?: string;
      sessionKey?: string;
      after?: WorkboardCardCursor;
      limit: number;
    }
  | { kind: "board"; boardId: string }
  | { kind: "overview"; boardId?: string }
  | { kind: "session"; sessionKey: string }
  | { kind: "session-links"; sessionKey: string; boardId?: string }
  | {
      kind: "worker-context";
      cardId: string;
      boardId: string;
      agentId?: string;
      parentIds: readonly string[];
    };

export type WorkboardCardSummaryRecord = {
  id: string;
  title: string;
  status: WorkboardCard["status"];
  priority: WorkboardCard["priority"];
  labels: string[];
  boardId: string;
  agentId?: string;
  position: number;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  askKind?: WorkboardOperatorAskKind;
  lastProofStatus?: WorkboardProofStatus;
};

export type WorkboardCardSummaryQuery = {
  boardId?: string;
  query?: string;
  after?: WorkboardCardCursor;
  limit: number;
};

export type WorkboardCardOverviewLinkRecord = {
  type: WorkboardLinkType;
  targetCardId: string;
};

export type WorkboardCardOverviewRecord = WorkboardCardSummaryRecord & {
  createdByCardId?: string;
  links: WorkboardCardOverviewLinkRecord[];
  linksTruncated: boolean;
};

export type WorkboardCardSummaryPageRecord = {
  items: WorkboardCardOverviewRecord[];
  total: number;
  hasMore: boolean;
};

export type WorkboardDecisionCandidateRecord = WorkboardCardSummaryRecord & {
  notes?: string;
  decisionOptions?: WorkboardDecisionOption[];
};

export type WorkboardCardDetailRecord = WorkboardCardSummaryRecord & {
  notes?: string;
  ask?: string;
  sessionKey?: string;
  claimed: boolean;
  links: Array<{ type: WorkboardLinkType; targetCardId?: string; title?: string }>;
  linksTruncated: boolean;
  lastProof?: {
    status: WorkboardProofStatus;
    createdAt: number;
    label?: string;
  };
  artifactCount: number;
  decisionOptions?: WorkboardDecisionOption[];
  createdByCardId?: string;
  interactionSessionKey?: string;
  openReviewDocumentIds: string[];
};

export type WorkboardCardStore = Omit<WorkboardKeyedStore, "entries"> & {
  entries(
    scope?: WorkboardCardReadScope,
  ): Promise<Array<{ key: string; value: PersistedWorkboardCard }>>;
  registerIfAbsent(key: string, value: PersistedWorkboardCard): Promise<boolean>;
  registerIfUpdatedAt(
    key: string,
    value: PersistedWorkboardCard,
    expectedUpdatedAt: number,
  ): Promise<boolean>;
  deleteIfUpdatedAt(key: string, expectedUpdatedAt: number): Promise<boolean>;
  claimIfOwnerAvailable(
    key: string,
    value: PersistedWorkboardCard,
    expectedUpdatedAt: number,
    ownerSlot: WorkboardOwnerSlot,
  ): Promise<WorkboardOwnerClaimResult>;
  findCardIdsByPrefix(prefix: string): Promise<string[]>;
  listCardStatuses(ids: readonly string[]): Promise<Array<{ id: string; status: string }>>;
  listBoardAggregates(): Promise<WorkboardBoardCardAggregate[]>;
  listStatsAggregates(boardId?: string): Promise<WorkboardCardStatsAggregate[]>;
  hasCards(boardId: string): Promise<boolean>;
  listCardSummaries(scope: WorkboardCardSummaryQuery): Promise<WorkboardCardSummaryPageRecord>;
  listDecisionCandidates(
    limit: number,
  ): Promise<{ items: WorkboardDecisionCandidateRecord[]; total: number }>;
  getCardDetail(id: string): Promise<WorkboardCardDetailRecord | undefined>;
};

export type WorkboardPersistence = {
  cards: WorkboardCardStore;
  boards: WorkboardKeyedStore<PersistedWorkboardBoard>;
  sessionsBoard: WorkboardSessionsBoardStore;
  subscriptions: WorkboardSubscriptionStore;
  attachments: WorkboardKeyedStore<PersistedWorkboardAttachment>;
};
