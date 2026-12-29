import {
  resolveWorkboardCardNotice,
  resolveWorkboardDecisionChoices,
  WORKBOARD_DECISION_LABEL,
  type WorkboardCardCursor,
  type WorkboardCardDetailResult,
  type WorkboardCardSummary,
  type WorkboardCardSummaryPage,
  type WorkboardChange,
  type WorkboardDecisionListResult,
  type WorkboardDecisionOption,
} from "@openclaw/workboard-contract";
import type {
  WorkboardCardDetailRecord,
  WorkboardCardStore,
  WorkboardCardSummaryRecord,
} from "./persistence-types.js";
import { normalizeBoardId } from "./store-normalizers.js";

type AtlasQueries = Pick<
  WorkboardCardStore,
  "listCardSummaries" | "listDecisionCandidates" | "getCardDetail"
>;
type RunRead = <T>(
  query: (cards: AtlasQueries, revision: WorkboardChange) => Promise<T>,
) => Promise<T>;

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

export class WorkboardAtlasReader {
  constructor(private readonly read: RunRead) {}

  overview(options: {
    boardId?: unknown;
    query?: string;
    after?: WorkboardCardCursor;
    limit: number;
  }): Promise<WorkboardCardSummaryPage> {
    return this.read(async (cards, revision) => {
      const boardId = normalizeBoardId(options.boardId);
      const record = await cards.listCardSummaries({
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
        revision: { ...revision, ...(boardId === undefined ? {} : { boardId }) },
      };
    });
  }

  decisions(limit: number): Promise<WorkboardDecisionListResult> {
    return this.read(async (cards, revision) => {
      const result = await cards.listDecisionCandidates(limit);
      return {
        cards: result.items.map((record) => ({
          ...presentCardSummary(record),
          choices: presentDecisionChoices(record),
        })),
        total: result.total,
        truncated: result.total > result.items.length,
        revision: { ...revision },
      };
    });
  }

  detail(id: string): Promise<WorkboardCardDetailResult | undefined> {
    return this.read(async (cards, revision) => {
      const record: WorkboardCardDetailRecord | undefined = await cards.getCardDetail(id);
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
        revision: { ...revision },
      };
    });
  }
}
