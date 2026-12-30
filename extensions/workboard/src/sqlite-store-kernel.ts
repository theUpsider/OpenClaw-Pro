import {
  WORKBOARD_ATLAS_LIMITS,
  WORKBOARD_DECISION_LABEL,
  WORKBOARD_LINK_TYPES,
  WORKBOARD_PRIORITIES,
  WORKBOARD_PROOF_STATUSES,
  WORKBOARD_STATUSES,
  normalizeWorkboardSessionsBoardSpec,
  type WorkboardCard,
  type WorkboardMetadata,
  type WorkboardExecution,
  type WorkboardDecisionOption,
  type WorkboardOperatorAskKind,
  type WorkboardProofStatus,
} from "@openclaw/workboard-contract";
import {
  runEngineStoreReadSnapshot,
  type DatabaseEngineInput,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import {
  assertTransactionUsable,
  executeSqliteQueryTakeFirstSync,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  runSqliteImmediateTransactionSync,
  type SqliteWorkerTransactionOptions,
  type SynchronousSqliteCallback,
  sqliteStringSet,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { definedFields } from "../record-fields.js";
import type {
  PersistedWorkboardAttachment,
  PersistedWorkboardBoard,
  PersistedWorkboardCard,
  PersistedWorkboardNotificationSubscription,
  WorkboardCardDetailRecord,
  WorkboardCardOverviewLinkRecord,
  WorkboardCardStore,
  WorkboardCardReadScope,
  WorkboardCardSummaryPageRecord,
  WorkboardCardSummaryQuery,
  WorkboardCardSummaryRecord,
  WorkboardCardStatsAggregate,
  WorkboardDecisionCandidateRecord,
  WorkboardKeyedStore,
  WorkboardOwnerClaimResult,
  WorkboardOwnerSlot,
  WorkboardPersistence,
  WorkboardSubscriptionStore,
} from "./persistence-types.js";
import {
  blobToBase64,
  findCardIdsByPrefix,
  jsonValue,
  loadCardChildRows,
  numberValue,
  parseJson,
  readAttachment,
  readCard,
  requiredNumber,
  requiredString,
  stringValue,
  type Row,
  type WorkboardCardDatabase,
} from "./sqlite-store-records.js";
import { createWorkboardDatabase, type WorkboardSqlConnection } from "./sqlite-store-schema.js";
import { readSessionLinkedCardIds } from "./sqlite-store-session-links.js";
import { WorkboardSqliteSessionsBoardStore } from "./sqlite-store-sessions-board.js";
import { bindNull, insertCard, prepareWorkboardUpsert } from "./sqlite-store-write.js";
import {
  MAX_WORKER_CONTEXT_PARENTS,
  MAX_WORKER_CONTEXT_RECENT_CARDS,
  WORKBOARD_PARALLELIZABLE_LABEL,
  addWorkboardOwnerSlot,
  workboardCardConsumesOwnerSlot,
  workboardCardIsParallelizable,
  workboardCardSlotOwner,
  workboardOwnerSlotAdmitsCard,
  workboardOwnerSlotLimit,
  type WorkboardOwnerSlotUsage,
} from "./store-constants.js";

type SyncStore<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => R : never;
};
export type WorkboardSqliteKernel = {
  [K in keyof WorkboardPersistence]: SyncStore<WorkboardPersistence[K]>;
} & {
  assertSettled(this: void): void;
  close(this: void): void;
  withWriteTransaction<T, CommitResult = void>(
    operation: SynchronousSqliteCallback<T>,
    options?: SqliteWorkerTransactionOptions<CommitResult>,
  ): T;
};

function keyedEntries<T>(rows: Iterable<Row>, read: (row: Row) => T) {
  return Array.from(rows, (row) => ({
    key: requiredString(row, "id"),
    value: read(row),
  }));
}

type SummaryExtras = {
  askKind?: WorkboardOperatorAskKind;
  lastProofStatus?: WorkboardProofStatus;
  createdByCardId?: string;
  notes?: string;
  decisionOptions?: WorkboardDecisionOption[];
};

function sqlPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function askKindValue(value: unknown): WorkboardOperatorAskKind | undefined {
  return value === "input" || value === "external" ? value : undefined;
}

function proofStatusValue(value: unknown): WorkboardProofStatus | undefined {
  return WORKBOARD_PROOF_STATUSES.find((status) => status === value);
}

function requiredMember<T extends string>(row: Row, key: string, values: readonly T[]): T {
  const raw = requiredString(row, key);
  const member = values.find((value) => value === raw);
  if (member === undefined) {
    throw new Error("Invalid Workboard " + key);
  }
  return member;
}

function readStoredAutomation(row: Row): WorkboardMetadata["automation"] {
  // SAFETY: the Workboard writer serializes the normalized automation field into this column.
  return parseJson(row.automation_json) as WorkboardMetadata["automation"];
}

class WorkboardSqliteCardStore implements SyncStore<WorkboardCardStore> {
  constructor(private readonly db: WorkboardSqlConnection) {}

  private matchesUpdatedAt(key: string, expectedUpdatedAt: number): boolean {
    const current = executeSqliteQueryTakeFirstSync(
      this.db,
      getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
        .selectFrom("workboard_cards")
        .select("updated_at")
        .where("id", "=", key),
    );
    return current !== undefined && numberValue(current, "updated_at") === expectedUpdatedAt;
  }

  register(_key: string, value: PersistedWorkboardCard): void {
    runSqliteImmediateTransactionSync(this.db, () => insertCard(this.db, value.card));
  }

  registerIfAbsent(key: string, value: PersistedWorkboardCard): boolean {
    return runSqliteImmediateTransactionSync(this.db, () =>
      insertCard(this.db, value.card, { mode: "absent", key }),
    );
  }

  registerIfUpdatedAt(
    key: string,
    value: PersistedWorkboardCard,
    expectedUpdatedAt: number,
  ): boolean {
    return runSqliteImmediateTransactionSync(this.db, () =>
      insertCard(this.db, value.card, { mode: "updated", key, updatedAt: expectedUpdatedAt }),
    );
  }

  claimIfOwnerAvailable(
    key: string,
    value: PersistedWorkboardCard,
    expectedUpdatedAt: number,
    { ownerId, now }: WorkboardOwnerSlot,
  ): WorkboardOwnerClaimResult {
    return runSqliteImmediateTransactionSync(this.db, () => {
      const query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db);
      const current = executeSqliteQueryTakeFirstSync(
        this.db,
        query
          .selectFrom("workboard_cards")
          .selectAll()
          .where("id", "=", key)
          .where("updated_at", "=", expectedUpdatedAt),
      );
      if (!current) {
        return "conflict";
      }
      const candidates = query
        .selectFrom("workboard_cards")
        .select([
          "id",
          "status",
          "agent_id",
          "claim_json",
          "automation_json",
          "board_id",
          "execution_id",
          "execution_status",
        ])
        .where("id", "!=", key)
        .where((eb) => eb.or([eb("archived_at", "is", null), eb("archived_at", "=", 0)]))
        .where((eb) =>
          eb.or([
            eb("status", "=", "running"),
            eb.and([eb("execution_id", "!=", ""), eb("execution_status", "=", "running")]),
            eb.and([eb("claim_json", "is not", null), eb("status", "!=", "done")]),
          ]),
        );
      // Labels live in a child table, so the opt-in marker needs its own lookup.
      // Scope it to the candidate cards: a full-table scan inside an IMMEDIATE
      // write transaction would grow with the store, not with the board. Compare
      // with the shared helper, so the gate matches the dispatcher's label rule
      // exactly instead of re-implementing its case handling in SQL.
      const candidateRows = [...iterateSqliteQuerySync(this.db, candidates)];
      const candidateIds = candidateRows
        .map((row) => stringValue(row, "id"))
        .filter((id): id is string => Boolean(id));
      const parallelizableLabelIds = new Set<string>();
      if (candidateIds.length > 0) {
        for (const labelRow of iterateSqliteQuerySync(
          this.db,
          query
            .selectFrom("workboard_card_labels")
            .select(["card_id", "label"])
            .where("card_id", "in", sqliteStringSet(candidateIds)),
        )) {
          const labelledCardId = stringValue(labelRow, "card_id");
          const label = stringValue(labelRow, "label");
          if (labelledCardId && label && workboardCardIsParallelizable({ labels: [label] })) {
            parallelizableLabelIds.add(labelledCardId);
          }
        }
      }
      const boards = new WorkboardSqliteBoardStore(this.db);
      const limits = new Map<string, number | undefined>();
      const boardLimit = (id: string) => {
        if (!limits.has(id)) {
          limits.set(id, boards.lookup(id)?.board.orchestration?.maxActivePerOwner);
        }
        return limits.get(id);
      };
      const ownerUsage = new Map<string, WorkboardOwnerSlotUsage>();
      for (const row of candidateRows) {
        const rowId = requiredString(row, "id");
        // SAFETY: insertCard serializes WorkboardMetadata.claim; this keeps readMetadata's optional JSON boundary.
        const metadata: WorkboardMetadata = {
          claim: parseJson(row.claim_json) as WorkboardMetadata["claim"],
        };
        const card = {
          // SAFETY: insertCard persists WorkboardCard.status; this keeps readCard's required-string boundary.
          status: requiredString(row, "status") as WorkboardCard["status"],
          agentId: stringValue(row, "agent_id"),
          metadata,
          execution: stringValue(row, "execution_id")
            ? {
                // SAFETY: insertCard persists WorkboardExecution.status; this keeps readExecution's required-string boundary.
                status: requiredString(row, "execution_status") as WorkboardExecution["status"],
              }
            : undefined,
        };
        if (!workboardCardConsumesOwnerSlot(card, now)) {
          continue;
        }
        if (workboardCardSlotOwner(card) !== ownerId) {
          continue;
        }
        // Decode automation only for rows that actually compete for this owner:
        // a malformed row on an unrelated card must not fail the whole claim.
        // SAFETY: insertCard serializes WorkboardMetadata.automation unchanged.
        metadata.automation = parseJson(row.automation_json) as WorkboardMetadata["automation"];
        const cardLimit = workboardOwnerSlotLimit(
          {
            labels: parallelizableLabelIds.has(rowId) ? [WORKBOARD_PARALLELIZABLE_LABEL] : [],
            metadata: card.metadata,
          },
          boardLimit(requiredString(row, "board_id")),
        );
        addWorkboardOwnerSlot(ownerUsage, ownerId, cardLimit);
      }
      // Read the target board inside the same transaction as competing slots.
      const targetLimit = workboardOwnerSlotLimit(
        {
          // A claim does not change labels, and `expectedUpdatedAt` already rejects a
          // concurrent edit, so the incoming payload is the authoritative label set.
          labels: value.card.labels,
          // SAFETY: insertCard serializes WorkboardMetadata.automation unchanged.
          metadata: value.card.metadata as WorkboardMetadata | undefined,
        },
        boardLimit(requiredString(current, "board_id")),
      );
      if (!workboardOwnerSlotAdmitsCard(ownerUsage, ownerId, targetLimit)) {
        const usage = ownerUsage.get(ownerId)!;
        return { ownerBusy: { count: usage.count, limit: Math.min(usage.limit, targetLimit) } };
      }
      insertCard(this.db, value.card);
      return "updated";
    });
  }

  deleteIfUpdatedAt(key: string, expectedUpdatedAt: number): boolean {
    return runSqliteImmediateTransactionSync(this.db, () => {
      if (!this.matchesUpdatedAt(key, expectedUpdatedAt)) {
        return false;
      }
      this.deleteCard(key);
      return true;
    });
  }

  lookup(key: string): PersistedWorkboardCard | undefined {
    const row = this.db.prepare("SELECT * FROM workboard_cards WHERE id = ?").get(key);
    return row ? { version: 1, card: readCard(this.db, row) } : undefined;
  }

  delete(key: string): boolean {
    const result = runSqliteImmediateTransactionSync(this.db, () => this.deleteCard(key));
    return result.changes > 0;
  }

  private deleteCard(key: string) {
    this.db
      .prepare(
        `
          DELETE FROM workboard_attachment_blobs
          WHERE attachment_id IN (
            SELECT id FROM workboard_card_attachments WHERE card_id = ?
          )
        `,
      )
      .run(key);
    return this.db.prepare("DELETE FROM workboard_cards WHERE id = ?").run(key);
  }

  private workerContextCardIds(
    scope: Extract<WorkboardCardReadScope, { kind: "worker-context" }>,
  ): string[] {
    const query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db);
    const doneParents = new Set(
      scope.parentIds.length === 0
        ? []
        : Array.from(
            iterateSqliteQuerySync(
              this.db,
              query
                .selectFrom("workboard_cards")
                .select("id")
                .where("id", "in", sqliteStringSet(scope.parentIds))
                .where("status", "=", "done"),
            ),
            (row) => requiredString(row, "id"),
          ),
    );
    const parents = scope.parentIds
      .filter((id) => doneParents.has(id))
      .slice(-MAX_WORKER_CONTEXT_PARENTS);
    const recent = scope.agentId
      ? Array.from(
          iterateSqliteQuerySync(
            this.db,
            query
              .selectFrom("workboard_cards")
              .select("id")
              .where("board_id", "=", scope.boardId)
              .where("agent_id", "=", scope.agentId)
              .where("status", "=", "done")
              .where("id", "!=", scope.cardId)
              .orderBy("updated_at", "desc")
              .orderBy("position", "asc")
              .orderBy("created_at", "asc")
              .orderBy("id", "asc")
              .limit(MAX_WORKER_CONTEXT_RECENT_CARDS),
          ),
          (row) => requiredString(row, "id"),
        )
      : [];
    return [...new Set([...parents, ...recent])];
  }

  entries(scope?: WorkboardCardReadScope): Array<{ key: string; value: PersistedWorkboardCard }> {
    return scope?.kind === "worker-context" ||
      scope?.kind === "session-links" ||
      (scope?.kind === "page" && scope.sessionKey !== undefined)
      ? runEngineStoreReadSnapshot(this.db, () => this.readEntries(scope))
      : this.readEntries(scope);
  }

  private readEntries(
    scope?: WorkboardCardReadScope,
  ): Array<{ key: string; value: PersistedWorkboardCard }> {
    let query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
      .selectFrom("workboard_cards")
      .selectAll()
      .orderBy("created_at", "asc")
      .orderBy("id", "asc");
    if (scope?.kind === "page") {
      if (scope.boardId !== undefined) {
        query = query.where("board_id", "=", scope.boardId);
      }
      if (scope.sessionKey !== undefined) {
        const ids = readSessionLinkedCardIds(this.db, {
          kind: "session-links",
          sessionKey: scope.sessionKey,
          boardId: scope.boardId,
        });
        if (ids.length === 0) {
          return [];
        }
        query = query.where("id", "in", sqliteStringSet(ids));
      }
      const after = scope.after;
      if (after) {
        query = query.where((eb) =>
          eb.or([
            eb("position", ">", after.position),
            eb.and([eb("position", "=", after.position), eb("created_at", ">", after.createdAt)]),
            eb.and([
              eb("position", "=", after.position),
              eb("created_at", "=", after.createdAt),
              eb("id", ">", after.id),
            ]),
          ]),
        );
      }
      query = query
        .clearOrderBy()
        .orderBy("position", "asc")
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .limit(scope.limit);
    } else if (scope?.kind === "overview") {
      if (scope.boardId !== undefined) {
        query = query.where("board_id", "=", scope.boardId);
      }
    } else if (scope?.kind === "board") {
      query = query.where("board_id", "=", scope.boardId);
    } else if (scope?.kind === "session") {
      query = query.where((eb) =>
        eb.or([
          eb("session_key", "=", scope.sessionKey),
          eb.and([
            eb.or([eb("session_key", "is", null), eb("session_key", "=", "")]),
            eb("execution_id", "!=", ""),
            eb("execution_session_key", "=", scope.sessionKey),
          ]),
        ]),
      );
    } else if (scope?.kind === "session-links") {
      const ids = readSessionLinkedCardIds(this.db, scope);
      if (ids.length === 0) {
        return [];
      }
      query = query.where("id", "in", sqliteStringSet(ids));
    } else if (scope?.kind === "worker-context") {
      const ids = this.workerContextCardIds(scope);
      if (ids.length === 0) {
        return [];
      }
      query = query.where("id", "in", sqliteStringSet(ids));
    }
    const rows = Array.from(iterateSqliteQuerySync(this.db, query));
    if (scope !== undefined && rows.length === 0) {
      return [];
    }
    const preloaded = loadCardChildRows(
      this.db,
      scope === undefined ? undefined : rows.map((row) => requiredString(row, "id")),
      scope?.kind === "overview"
        ? { tables: ["workboard_card_labels", "workboard_card_attempts"], workerProtocol: false }
        : undefined,
    );
    return rows.map((row) => ({
      key: requiredString(row, "id"),
      value: { version: 1, card: readCard(this.db, row, preloaded) },
    }));
  }

  findCardIdsByPrefix(prefix: string): string[] {
    return findCardIdsByPrefix(this.db, prefix);
  }

  private labelsForCards(ids: readonly string[]): Map<string, string[]> {
    const labels = new Map<string, string[]>();
    if (ids.length === 0) {
      return labels;
    }
    const rows = iterateSqliteQuerySync(
      this.db,
      getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
        .selectFrom("workboard_card_labels")
        .select(["card_id", "label"])
        .where("card_id", "in", sqliteStringSet(ids))
        .orderBy("card_id", "asc")
        .orderBy("ordinal", "asc"),
    );
    for (const row of rows) {
      const cardId = requiredString(row, "card_id");
      const list = labels.get(cardId);
      if (list) {
        list.push(requiredString(row, "label"));
      } else {
        labels.set(cardId, [requiredString(row, "label")]);
      }
    }
    return labels;
  }

  private summaryFromRow(
    row: Row,
    labels: string[],
    extras: {
      askKind?: WorkboardOperatorAskKind;
      lastProofStatus?: WorkboardProofStatus;
    } = {},
  ): WorkboardCardSummaryRecord {
    const archivedAt = numberValue(row, "archived_at");
    const agentId = stringValue(row, "agent_id");
    return {
      id: requiredString(row, "id"),
      title: requiredString(row, "title"),
      status: requiredMember(row, "status", WORKBOARD_STATUSES),
      priority: requiredMember(row, "priority", WORKBOARD_PRIORITIES),
      labels,
      boardId: requiredString(row, "board_id"),
      ...(agentId === undefined ? {} : { agentId }),
      position: requiredNumber(row, "position"),
      createdAt: requiredNumber(row, "created_at"),
      updatedAt: requiredNumber(row, "updated_at"),
      archived: archivedAt !== undefined && archivedAt !== 0,
      ...(extras.askKind === undefined ? {} : { askKind: extras.askKind }),
      ...(extras.lastProofStatus === undefined ? {} : { lastProofStatus: extras.lastProofStatus }),
    };
  }

  private summaryExtrasForCards(
    ids: readonly string[],
    view: "overview" | "decisions",
  ): Map<string, SummaryExtras> {
    const extras = new Map<string, SummaryExtras>();
    if (ids.length === 0) {
      return extras;
    }
    const query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db);
    const automationRows = iterateSqliteQuerySync(
      this.db,
      query
        .selectFrom("workboard_cards")
        .select(["id", "automation_json"])
        .$if(view === "decisions", (qb) => qb.select("notes"))
        .where("id", "in", sqliteStringSet(ids)),
    );
    for (const row of automationRows) {
      const entry: SummaryExtras = {};
      extras.set(requiredString(row, "id"), entry);
      let automation: WorkboardMetadata["automation"];
      try {
        automation = readStoredAutomation(row);
      } catch (error) {
        if (view === "overview" && error instanceof SyntaxError) {
          continue;
        }
        throw error;
      }
      const askKind = askKindValue(automation?.askKind);
      if (askKind) {
        entry.askKind = askKind;
      }
      if (view === "decisions") {
        const notes = stringValue(row, "notes");
        if (notes !== undefined) {
          entry.notes = notes;
        }
        if (automation?.decisionOptions !== undefined) {
          entry.decisionOptions = automation.decisionOptions;
        }
      } else if (
        typeof automation?.createdByCardId === "string" &&
        automation.createdByCardId.trim()
      ) {
        entry.createdByCardId = automation.createdByCardId.trim();
      }
    }
    const rankedProofs = query
      .selectFrom("workboard_card_proof")
      .select(["card_id", "status"])
      .select((eb) =>
        eb.fn
          .agg<number>("row_number")
          .over((window) =>
            window.partitionBy("card_id").orderBy("created_at", "desc").orderBy("ordinal", "asc"),
          )
          .as("rank"),
      )
      .where("card_id", "in", sqliteStringSet(ids));
    const proofRows = iterateSqliteQuerySync(
      this.db,
      query
        .selectFrom(rankedProofs.as("proofs"))
        .select(["card_id", "status"])
        .where("rank", "=", 1),
    );
    for (const row of proofRows) {
      const status = proofStatusValue(stringValue(row, "status"));
      const entry = extras.get(requiredString(row, "card_id"));
      if (entry && status) {
        entry.lastProofStatus = status;
      }
    }
    return extras;
  }

  private overviewLinksForCards(
    ids: readonly string[],
    limit: number,
  ): Map<string, { links: WorkboardCardOverviewLinkRecord[]; linksTruncated: boolean }> {
    const result = new Map<
      string,
      { links: WorkboardCardOverviewLinkRecord[]; linksTruncated: boolean }
    >();
    if (ids.length === 0) {
      return result;
    }
    const placeholders = sqlPlaceholders(ids.length);
    const rows = this.db
      .prepare(
        `
          SELECT card_id, type, target_card_id
          FROM (
            SELECT
              card_id,
              type,
              target_card_id,
              ROW_NUMBER() OVER (PARTITION BY card_id ORDER BY ordinal ASC) AS row_number
            FROM workboard_card_links
            WHERE card_id IN (${placeholders})
              AND target_card_id IS NOT NULL
              AND target_card_id <> ''
          )
          WHERE row_number <= ?
          ORDER BY card_id ASC, row_number ASC
        `,
      )
      .all(...ids, limit + 1);
    for (const row of rows) {
      const cardId = requiredString(row, "card_id");
      const link: WorkboardCardOverviewLinkRecord = {
        type: requiredMember(row, "type", WORKBOARD_LINK_TYPES),
        targetCardId: requiredString(row, "target_card_id"),
      };
      const bucket = result.get(cardId) ?? { links: [], linksTruncated: false };
      if (bucket.links.length < limit) {
        bucket.links.push(link);
      } else {
        bucket.linksTruncated = true;
      }
      result.set(cardId, bucket);
    }
    return result;
  }

  private lastProofForCard(id: string): WorkboardCardDetailRecord["lastProof"] {
    const row = this.db
      .prepare(
        `
          SELECT status, created_at, label
          FROM workboard_card_proof
          WHERE card_id = ?
          ORDER BY created_at DESC, ordinal ASC
          LIMIT 1
        `,
      )
      .get(id);
    if (!row) {
      return undefined;
    }
    const status = proofStatusValue(stringValue(row, "status"));
    if (!status) {
      return undefined;
    }
    const label = stringValue(row, "label")
      ?.trim()
      .slice(0, WORKBOARD_ATLAS_LIMITS.detailProofLabelMax);
    return {
      status,
      createdAt: requiredNumber(row, "created_at"),
      ...(label ? { label } : {}),
    };
  }

  private artifactCountForCard(id: string): number {
    const row = this.db
      .prepare(
        `
          SELECT
            (SELECT COUNT(*) FROM workboard_card_artifacts WHERE card_id = ?) +
            (SELECT COUNT(*) FROM workboard_card_attachments WHERE card_id = ?) AS total
        `,
      )
      .get(id, id);
    return row ? (numberValue(row, "total") ?? 0) : 0;
  }

  listCardSummaries(scope: WorkboardCardSummaryQuery): WorkboardCardSummaryPageRecord {
    return runEngineStoreReadSnapshot(this.db, () => this.readCardSummaries(scope));
  }

  private readCardSummaries(scope: WorkboardCardSummaryQuery): WorkboardCardSummaryPageRecord {
    const summaryColumns = [
      "id",
      "board_id",
      "title",
      "status",
      "priority",
      "agent_id",
      "position",
      "created_at",
      "updated_at",
      "archived_at",
    ] as const;
    const filtered = () => {
      let query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db).selectFrom("workboard_cards");
      if (scope.boardId !== undefined) {
        query = query.where("board_id", "=", scope.boardId);
      }
      const term = scope.query;
      if (term) {
        // Literal title substring, not a LIKE pattern. Both engines use a one-based index.
        const position =
          "query" in this.db && typeof this.db.query === "function" ? "strpos" : "instr";
        query = query.where((eb) =>
          eb(
            eb.fn<number>(position, [
              eb.fn<string>("lower", ["title"]),
              eb.fn<string>("lower", [eb.val(term)]),
            ]),
            ">",
            0,
          ),
        );
      }
      return query;
    };
    const totalRow = executeSqliteQueryTakeFirstSync(
      this.db,
      filtered().select((eb) => eb.fn.countAll<number>().as("total")),
    );
    const total = totalRow ? (numberValue(totalRow, "total") ?? 0) : 0;
    let query = filtered()
      .select(summaryColumns)
      .clearOrderBy()
      .orderBy("position", "asc")
      .orderBy("created_at", "asc")
      .orderBy("id", "asc")
      .limit(scope.limit + 1);
    const after = scope.after;
    if (after) {
      query = query.where((eb) =>
        eb.or([
          eb("position", ">", after.position),
          eb.and([eb("position", "=", after.position), eb("created_at", ">", after.createdAt)]),
          eb.and([
            eb("position", "=", after.position),
            eb("created_at", "=", after.createdAt),
            eb("id", ">", after.id),
          ]),
        ]),
      );
    }
    const rows = Array.from(iterateSqliteQuerySync(this.db, query));
    const pageRows = rows.slice(0, scope.limit);
    const pageIds = pageRows.map((row) => requiredString(row, "id"));
    const labels = this.labelsForCards(pageIds);
    const extras = this.summaryExtrasForCards(pageIds, "overview");
    const links = this.overviewLinksForCards(pageIds, WORKBOARD_ATLAS_LIMITS.overviewLinksMax);
    return {
      items: pageRows.map((row) => {
        const id = requiredString(row, "id");
        const extra = extras.get(id);
        const linkEntry = links.get(id) ?? { links: [], linksTruncated: false };
        const item = Object.assign(
          this.summaryFromRow(row, labels.get(id) ?? [], extra ?? {}),
          linkEntry,
        );
        if (extra?.createdByCardId !== undefined) {
          return Object.assign(item, { createdByCardId: extra.createdByCardId });
        }
        return item;
      }),
      total,
      hasMore: rows.length > scope.limit,
    };
  }

  listDecisionCandidates(limit: number): {
    items: WorkboardDecisionCandidateRecord[];
    total: number;
  } {
    return runEngineStoreReadSnapshot(this.db, () => this.readDecisionCandidates(limit));
  }

  private readDecisionCandidates(limit: number): {
    items: WorkboardDecisionCandidateRecord[];
    total: number;
  } {
    const rows = Array.from(
      iterateSqliteQuerySync(
        this.db,
        getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
          .selectFrom("workboard_cards")
          .select([
            "id",
            "board_id",
            "title",
            "status",
            "priority",
            "agent_id",
            "position",
            "created_at",
            "updated_at",
            "archived_at",
          ])
          .where("status", "=", "blocked")
          .where((eb) => eb.or([eb("archived_at", "is", null), eb("archived_at", "=", 0)]))
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom("workboard_card_labels")
                .select("card_id")
                .whereRef("card_id", "=", "workboard_cards.id")
                .where((label) =>
                  label(
                    label.fn<string>("lower", [label.fn<string>("trim", ["label"])]),
                    "=",
                    WORKBOARD_DECISION_LABEL,
                  ),
                ),
            ),
          )
          .select((eb) => eb.fn.countAll<number>().over().as("total"))
          .orderBy((eb) =>
            eb
              .case()
              .when("priority", "=", "urgent")
              .then(0)
              .when("priority", "=", "high")
              .then(1)
              .when("priority", "=", "normal")
              .then(2)
              .when("priority", "=", "low")
              .then(3)
              .else(9)
              .end(),
          )
          .orderBy("updated_at", "asc")
          .orderBy("id", "asc")
          .limit(limit),
      ),
    );
    const ids = rows.map((row) => requiredString(row, "id"));
    const labels = this.labelsForCards(ids);
    const extras = this.summaryExtrasForCards(ids, "decisions");
    return {
      items: rows.map((row) => {
        const id = requiredString(row, "id");
        return Object.assign(this.summaryFromRow(row, labels.get(id) ?? []), extras.get(id));
      }),
      total: rows[0] ? requiredNumber(rows[0], "total") : 0,
    };
  }

  getCardDetail(id: string): WorkboardCardDetailRecord | undefined {
    return runEngineStoreReadSnapshot(this.db, () => this.readCardDetail(id));
  }

  private readCardDetail(id: string): WorkboardCardDetailRecord | undefined {
    const row = executeSqliteQueryTakeFirstSync(
      this.db,
      getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
        .selectFrom("workboard_cards")
        .select([
          "id",
          "board_id",
          "title",
          "notes",
          "status",
          "priority",
          "agent_id",
          "session_key",
          "position",
          "created_at",
          "updated_at",
          "archived_at",
          "claim_json",
          "automation_json",
          "interaction_json",
          "review_requests_json",
        ])
        .where("id", "=", id),
    );
    if (!row) {
      return undefined;
    }
    const labels = this.labelsForCards([id]).get(id) ?? [];
    const linkRows = Array.from(
      iterateSqliteQuerySync(
        this.db,
        getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
          .selectFrom("workboard_card_links")
          .select(["type", "target_card_id", "title"])
          .where("card_id", "=", id)
          .orderBy("ordinal", "asc")
          .limit(WORKBOARD_ATLAS_LIMITS.detailLinksMax + 1),
      ),
    );
    const automation = readStoredAutomation(row);
    // SAFETY: the interaction column is written from normalized WorkboardMetadata.interaction.
    const interaction = parseJson(row.interaction_json) as WorkboardMetadata["interaction"];
    const storedRequests = parseJson(row.review_requests_json);
    // SAFETY: insertCard writes the normalized review request list into review_requests_json.
    const reviewRequests = storedRequests as WorkboardMetadata["reviewRequests"];
    const openReviewDocumentIds = (reviewRequests ?? [])
      .filter((entry) => entry?.status === "open" && typeof entry.documentId === "string")
      .map((entry) => entry.documentId)
      .slice(0, WORKBOARD_ATLAS_LIMITS.detailReviewRequestMax);
    const notes = stringValue(row, "notes");
    const sessionKey = stringValue(row, "session_key");
    const askKind = askKindValue(automation?.askKind);
    const rawAsk = typeof automation?.ask === "string" ? automation.ask.trim() : undefined;
    const ask = rawAsk ? rawAsk.slice(0, WORKBOARD_ATLAS_LIMITS.detailAskMax) : undefined;
    const lastProof = this.lastProofForCard(id);
    const artifactCount = this.artifactCountForCard(id);
    const links: WorkboardCardDetailRecord["links"] = [];
    for (const link of linkRows.slice(0, WORKBOARD_ATLAS_LIMITS.detailLinksMax)) {
      const targetCardId = stringValue(link, "target_card_id");
      const title = stringValue(link, "title");
      links.push({
        type: requiredMember(link, "type", WORKBOARD_LINK_TYPES),
        ...(targetCardId === undefined ? {} : { targetCardId }),
        ...(title === undefined ? {} : { title }),
      });
    }
    return {
      ...this.summaryFromRow(row, labels, {
        ...(askKind === undefined ? {} : { askKind }),
        ...(lastProof === undefined ? {} : { lastProofStatus: lastProof.status }),
      }),
      ...(notes === undefined ? {} : { notes }),
      ...(ask === undefined ? {} : { ask }),
      ...(sessionKey === undefined ? {} : { sessionKey }),
      claimed: parseJson(row.claim_json) !== undefined,
      links,
      linksTruncated: linkRows.length > WORKBOARD_ATLAS_LIMITS.detailLinksMax,
      ...(lastProof === undefined ? {} : { lastProof }),
      artifactCount,
      ...(automation?.decisionOptions === undefined
        ? {}
        : { decisionOptions: automation.decisionOptions }),
      ...(automation?.createdByCardId === undefined
        ? {}
        : { createdByCardId: automation.createdByCardId }),
      ...(interaction?.sessionKey === undefined
        ? {}
        : { interactionSessionKey: interaction.sessionKey }),
      openReviewDocumentIds,
    };
  }

  listCardStatuses(ids: readonly string[]): Array<{ id: string; status: string }> {
    if (ids.length === 0) {
      return [];
    }
    const query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
      .selectFrom("workboard_cards")
      .select(["id", "status"])
      .where("id", "in", sqliteStringSet(ids));
    return Array.from(iterateSqliteQuerySync(this.db, query), (row) => ({
      id: requiredString(row, "id"),
      status: requiredString(row, "status"),
    }));
  }

  listBoardAggregates() {
    const rows = this.db
      .prepare(
        `
          SELECT
            board_id,
            status,
            COUNT(*) AS total,
            SUM(CASE WHEN archived_at IS NOT NULL AND archived_at <> 0 THEN 1 ELSE 0 END) AS archived,
            MAX(updated_at) AS updated_at
          FROM workboard_cards
          GROUP BY board_id, status
          ORDER BY board_id ASC, status ASC
        `,
      )
      .all();
    return rows.map((row) => ({
      boardId: requiredString(row, "board_id"),
      // SAFETY: insertCard persists the WorkboardCard status unchanged.
      status: requiredString(row, "status") as WorkboardCard["status"],
      total: requiredNumber(row, "total"),
      archived: requiredNumber(row, "archived"),
      updatedAt: requiredNumber(row, "updated_at"),
    }));
  }

  listStatsAggregates(boardId?: string): WorkboardCardStatsAggregate[] {
    let query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
      .selectFrom("workboard_cards")
      .select((eb) => [
        "status",
        "agent_id",
        eb.fn.countAll<number>().as("total"),
        eb.fn
          .sum<number>(
            eb
              .case()
              .when(eb.and([eb("archived_at", "is not", null), eb("archived_at", "!=", 0)]))
              .then(1)
              .else(0)
              .end(),
          )
          .as("archived"),
        eb.fn.max<number>("updated_at").as("updated_at"),
        eb.fn
          .min<number>(
            eb
              .case()
              .when(
                eb.and([
                  eb("status", "=", "ready"),
                  eb.or([eb("archived_at", "is", null), eb("archived_at", "=", 0)]),
                ]),
              )
              .then(eb.ref("updated_at"))
              .else(null)
              .end(),
          )
          .as("oldest_ready_at"),
      ])
      .groupBy(["status", "agent_id"]);
    if (boardId !== undefined) {
      query = query.where("board_id", "=", boardId);
    }
    return Array.from(iterateSqliteQuerySync(this.db, query), (row) => ({
      // SAFETY: insertCard persists the normalized WorkboardCard status unchanged.
      status: requiredString(row, "status") as WorkboardCard["status"],
      agentId: stringValue(row, "agent_id"),
      total: requiredNumber(row, "total"),
      archived: requiredNumber(row, "archived"),
      updatedAt: requiredNumber(row, "updated_at"),
      oldestReadyAt: numberValue(row, "oldest_ready_at"),
    }));
  }

  hasCards(boardId: string): boolean {
    return (
      executeSqliteQueryTakeFirstSync(
        this.db,
        getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
          .selectFrom("workboard_cards")
          .select("id")
          .where("board_id", "=", boardId)
          .limit(1),
      ) !== undefined
    );
  }
}

function readBoard(row: Row): PersistedWorkboardBoard {
  const kind = stringValue(row, "kind");
  if (kind !== undefined && kind !== "cards" && kind !== "sessions") {
    throw new Error("invalid workboard board kind");
  }
  // SAFETY: Board registration serializes defaultWorkspace unchanged.
  const defaultWorkspace = parseJson(row.default_workspace_json) as
    | PersistedWorkboardBoard["board"]["defaultWorkspace"]
    | undefined;
  // SAFETY: Board registration serializes orchestration unchanged.
  const orchestration = parseJson(row.orchestration_json) as
    | PersistedWorkboardBoard["board"]["orchestration"]
    | undefined;
  // SAFETY: Board registration stores only normalized classification palettes.
  const classifications = parseJson(row.classifications_json) as
    | PersistedWorkboardBoard["board"]["classifications"]
    | undefined;
  return {
    version: 1,
    board: definedFields({
      id: requiredString(row, "id"),
      ...(kind ? { kind } : {}),
      ...(kind === "sessions"
        ? { sessions: normalizeWorkboardSessionsBoardSpec(parseJson(row.sessions_spec)) }
        : {}),
      name: stringValue(row, "name"),
      description: stringValue(row, "description"),
      icon: stringValue(row, "icon"),
      color: stringValue(row, "color"),
      automationJobId: stringValue(row, "automation_job_id"),
      ...(defaultWorkspace ? { defaultWorkspace } : {}),
      ...(orchestration ? { orchestration } : {}),
      ...(classifications ? { classifications } : {}),
      createdAt: requiredNumber(row, "created_at"),
      updatedAt: requiredNumber(row, "updated_at"),
      archivedAt: numberValue(row, "archived_at"),
    }),
  };
}

class WorkboardSqliteBoardStore implements SyncStore<WorkboardKeyedStore<PersistedWorkboardBoard>> {
  private readonly rowsQuery;

  constructor(private readonly db: WorkboardSqlConnection) {
    this.rowsQuery = getNodeSqliteKysely<{ workboard_boards: Row }>(db)
      .selectFrom("workboard_boards")
      .selectAll();
  }

  register(key: string, value: PersistedWorkboardBoard): void {
    const board = value.board;
    const write = prepareWorkboardUpsert(
      this.db,
      "workboard_boards",
      {
        id: () => board.id,
        name: () => bindNull(board.name),
        description: () => bindNull(board.description),
        icon: () => bindNull(board.icon),
        color: () => bindNull(board.color),
        kind: () => bindNull(board.kind),
        sessions_spec: () =>
          board.kind === "sessions"
            ? jsonValue(normalizeWorkboardSessionsBoardSpec(board.sessions))
            : null,
        automation_job_id: () => bindNull(board.automationJobId),
        default_workspace_json: () => jsonValue(board.defaultWorkspace),
        orchestration_json: () => jsonValue(board.orchestration),
        classifications_json: () => jsonValue(board.classifications),
        created_at: () => board.createdAt,
        updated_at: () => board.updatedAt,
        archived_at: () => bindNull(board.archivedAt),
      },
      ["kind", "sessions_spec"],
    );
    runSqliteImmediateTransactionSync(this.db, () => {
      const existing = this.lookup(key)?.board;
      if (existing && (existing.kind ?? "cards") !== (board.kind ?? "cards")) {
        throw new Error("board kind cannot be changed after creation.");
      }
      if (board.kind === "sessions" && !existing) {
        const card = executeSqliteQueryTakeFirstSync(
          this.db,
          getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
            .selectFrom("workboard_cards")
            .select("id")
            .where("board_id", "=", key)
            .limit(1),
        );
        if (key === "default" || card) {
          throw new Error("board kind cannot be changed after creation.");
        }
      }
      write();
    });
  }

  lookup(key: string): PersistedWorkboardBoard | undefined {
    const row = executeSqliteQueryTakeFirstSync(this.db, this.rowsQuery.where("id", "=", key));
    return row ? readBoard(row) : undefined;
  }

  delete(key: string): boolean {
    const result = executeSqliteQuerySync(
      this.db,
      getNodeSqliteKysely<{ workboard_boards: Row }>(this.db)
        .deleteFrom("workboard_boards")
        .where("id", "=", key),
    );
    return (result.numAffectedRows ?? 0n) > 0n;
  }

  entries(): Array<{ key: string; value: PersistedWorkboardBoard }> {
    return keyedEntries(
      iterateSqliteQuerySync(this.db, this.rowsQuery.orderBy("id", "asc")),
      readBoard,
    );
  }
}

function readSubscription(row: Row): PersistedWorkboardNotificationSubscription {
  // SAFETY: Subscription registration serializes eventKinds unchanged.
  const eventKinds = parseJson(row.event_kinds_json) as
    | PersistedWorkboardNotificationSubscription["subscription"]["eventKinds"]
    | undefined;
  // SAFETY: Subscription registration serializes deliveredEventIds unchanged.
  const deliveredEventIds = parseJson(row.delivered_event_ids_json) as
    | PersistedWorkboardNotificationSubscription["subscription"]["deliveredEventIds"]
    | undefined;
  return {
    version: 1,
    subscription: definedFields({
      id: requiredString(row, "id"),
      boardId: requiredString(row, "board_id"),
      cardId: stringValue(row, "card_id"),
      sessionKey: stringValue(row, "session_key"),
      runId: stringValue(row, "run_id"),
      target: stringValue(row, "target"),
      ...(eventKinds ? { eventKinds } : {}),
      lastEventAt: numberValue(row, "last_event_at"),
      lastEventId: stringValue(row, "last_event_id"),
      lastEventSequence: numberValue(row, "last_event_sequence"),
      ...(deliveredEventIds ? { deliveredEventIds } : {}),
      createdAt: requiredNumber(row, "created_at"),
      updatedAt: requiredNumber(row, "updated_at"),
    }),
  };
}

class WorkboardSqliteSubscriptionStore implements SyncStore<WorkboardSubscriptionStore> {
  private readonly rowsQuery;

  constructor(private readonly db: WorkboardSqlConnection) {
    this.rowsQuery = getNodeSqliteKysely<{ workboard_notification_subscriptions: Row }>(db)
      .selectFrom("workboard_notification_subscriptions")
      .selectAll();
  }

  register(_key: string, value: PersistedWorkboardNotificationSubscription): void {
    const subscription = value.subscription;
    prepareWorkboardUpsert(this.db, "workboard_notification_subscriptions", {
      id: () => subscription.id,
      board_id: () => subscription.boardId,
      card_id: () => bindNull(subscription.cardId),
      session_key: () => bindNull(subscription.sessionKey),
      run_id: () => bindNull(subscription.runId),
      target: () => bindNull(subscription.target),
      event_kinds_json: () => jsonValue(subscription.eventKinds),
      last_event_at: () => bindNull(subscription.lastEventAt),
      last_event_id: () => bindNull(subscription.lastEventId),
      last_event_sequence: () => bindNull(subscription.lastEventSequence),
      delivered_event_ids_json: () => jsonValue(subscription.deliveredEventIds),
      created_at: () => subscription.createdAt,
      updated_at: () => subscription.updatedAt,
    })();
  }

  lookup(key: string): PersistedWorkboardNotificationSubscription | undefined {
    const row = executeSqliteQueryTakeFirstSync(this.db, this.rowsQuery.where("id", "=", key));
    return row ? readSubscription(row) : undefined;
  }

  delete(key: string): boolean {
    const result = this.db
      .prepare("DELETE FROM workboard_notification_subscriptions WHERE id = ?")
      .run(key);
    return result.changes > 0;
  }

  entries(
    options: Parameters<WorkboardSubscriptionStore["entries"]>[0] = {},
  ): Array<{ key: string; value: PersistedWorkboardNotificationSubscription }> {
    let query = this.rowsQuery;
    if (options.boardId) {
      query = query.where("board_id", "=", options.boardId);
    }
    if (options.cardId) {
      query = query.where("card_id", "=", options.cardId);
    }
    return keyedEntries(
      iterateSqliteQuerySync(this.db, query.orderBy("created_at", "asc").orderBy("id", "asc")),
      readSubscription,
    );
  }
}

function readPersistedAttachment(row: Row): PersistedWorkboardAttachment {
  return {
    version: 1,
    attachment: readAttachment(row),
    contentBase64: blobToBase64(row.content),
  };
}

class WorkboardSqliteAttachmentStore implements SyncStore<
  WorkboardKeyedStore<PersistedWorkboardAttachment>
> {
  private readonly rowsQuery;

  constructor(private readonly db: WorkboardSqlConnection) {
    this.rowsQuery = getNodeSqliteKysely<{
      workboard_card_attachments: Row;
      workboard_attachment_blobs: Row;
    }>(db)
      .selectFrom("workboard_card_attachments as a")
      .innerJoin("workboard_attachment_blobs as b", "b.attachment_id", "a.id")
      .selectAll("a")
      .select("b.content");
  }

  register(_key: string, value: PersistedWorkboardAttachment): void {
    const attachment = value.attachment;
    this.db
      .prepare(
        `
          INSERT INTO workboard_attachment_blobs (attachment_id, content)
          VALUES (?, ?)
          ON CONFLICT(attachment_id) DO UPDATE SET content = excluded.content
        `,
      )
      .run(attachment.id, Buffer.from(value.contentBase64, "base64"));
  }

  lookup(key: string): PersistedWorkboardAttachment | undefined {
    const row = executeSqliteQueryTakeFirstSync(this.db, this.rowsQuery.where("a.id", "=", key));
    return row ? readPersistedAttachment(row) : undefined;
  }

  delete(key: string): boolean {
    const deleted = runSqliteImmediateTransactionSync(this.db, () => {
      this.db.prepare("DELETE FROM workboard_attachment_blobs WHERE attachment_id = ?").run(key);
      return this.db.prepare("DELETE FROM workboard_card_attachments WHERE id = ?").run(key);
    });
    return deleted.changes > 0;
  }

  entries(): Array<{ key: string; value: PersistedWorkboardAttachment }> {
    return keyedEntries(
      iterateSqliteQuerySync(
        this.db,
        this.rowsQuery.orderBy("a.created_at", "asc").orderBy("a.id", "asc"),
      ),
      readPersistedAttachment,
    );
  }
}

export function createWorkboardSqliteKernel(
  dbPath: string,
  retainClose?: (close: () => void) => void,
  postgresInput?: DatabaseEngineInput,
): WorkboardSqliteKernel {
  const { db, close } = createWorkboardDatabase(dbPath, retainClose, postgresInput);
  const boards = new WorkboardSqliteBoardStore(db);
  return {
    cards: new WorkboardSqliteCardStore(db),
    boards,
    sessionsBoard: new WorkboardSqliteSessionsBoardStore(db, boards),
    subscriptions: new WorkboardSqliteSubscriptionStore(db),
    attachments: new WorkboardSqliteAttachmentStore(db),
    assertSettled() {
      assertTransactionUsable(db);
      if (!db.isOpen) {
        throw new Error("Workboard database is closed");
      }
      if (db.isTransaction) {
        throw new Error("Workboard database left an unsettled transaction");
      }
    },
    close,
    withWriteTransaction: (operation, options) =>
      runSqliteImmediateTransactionSync(db, operation, options),
  };
}
