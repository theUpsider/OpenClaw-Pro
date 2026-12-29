import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  WorkboardCard,
  WorkboardCardDetailResult,
  WorkboardCardSummaryPage,
  WorkboardDecisionListResult,
  WorkboardPriority,
  WorkboardStatus,
} from "@openclaw/workboard-contract";
import { describe, expect, it } from "vitest";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import { WorkboardStore } from "./store.js";
import { createWorkboardSqliteKernel } from "./test/database-config.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import { createKernelStores } from "./test/sqlite-kernel.js";

const ENABLED = process.env.OPENCLAW_ATLAS_MEASURE === "1";
const COUNTS = (process.env.OPENCLAW_ATLAS_MEASURE_COUNTS ?? "1000,10000")
  .split(",")
  .map((value) => Number.parseInt(value.trim(), 10))
  .filter((value) => Number.isFinite(value) && value > 0);
const REPS = Number.parseInt(process.env.OPENCLAW_ATLAS_MEASURE_REPS ?? "3", 10) || 3;

type Seeded = {
  dbPath: string;
  decisionIds: string[];
  targetId: string;
  total: number;
};

function seedDatabase(dbPath: string, count: number): Seeded {
  const kernel = createWorkboardSqliteKernel(dbPath);
  const base = 1_800_000_000_000;
  const decisionIds: string[] = [];
  try {
    for (let index = 0; index < count; index += 1) {
      const isDecision = index >= count - 2;
      const id = `card-${String(index).padStart(6, "0")}`;
      const boardId = `board-${index % 8}`;
      const status: WorkboardStatus = isDecision ? "blocked" : index % 11 === 0 ? "review" : "todo";
      const priority: WorkboardPriority = isDecision
        ? index === count - 1
          ? "urgent"
          : "normal"
        : index % 17 === 0
          ? "high"
          : "normal";
      const labels = isDecision ? ["decision", "backend"] : index % 5 === 0 ? ["alpha"] : ["work"];
      const comments = Array.from({ length: 4 }, (_, entry) => ({
        id: `comment-${index}-${entry}`,
        body: `Synthetic comment ${entry} for ${id}: ${"x".repeat(180)}`,
        createdAt: base + index + entry,
      }));
      const proof = Array.from({ length: 3 }, (_, entry) => ({
        id: `proof-${index}-${entry}`,
        status: "passed" as const,
        label: `Check ${entry}`,
        note: "synthetic",
        createdAt: base + index + entry,
      }));
      const card: WorkboardCard = {
        id,
        title: `Synthetic card ${index}`,
        status,
        priority,
        labels,
        ...(index % 3 === 0 ? { agentId: "main" } : {}),
        position: index * 1000,
        createdAt: base + index,
        updatedAt: base + index,
        ...(isDecision ? { notes: "Choose:\n- [ ] Alpha\n- [ ] Beta\n" } : {}),
        metadata: {
          automation: {
            boardId,
            ...(isDecision
              ? {
                  decisionOptions: [
                    { label: "Alpha", description: "First synthetic option." },
                    { label: "Beta", recommended: true },
                  ],
                }
              : {}),
          },
          comments,
          proof,
        },
      };
      kernel.cards.register(id, { version: 1, card });
      if (isDecision) {
        decisionIds.push(id);
      }
    }
  } finally {
    kernel.close();
  }
  return {
    dbPath,
    decisionIds: decisionIds.toSorted(),
    targetId: `card-${String(count - 1).padStart(6, "0")}`,
    total: count,
  };
}

function median(values: number[]): number {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

type Measured = {
  calls: number;
  bytes: number;
  extra?: Record<string, unknown>;
};

async function measure(
  fn: () => Promise<Measured>,
  reps: number,
): Promise<{
  runs: Array<Measured & { ms: number }>;
  medianMs: number;
  minMs: number;
  maxMs: number;
}> {
  await fn(); // Warm-up outside the reported samples.
  const runs: Array<Measured & { ms: number }> = [];
  for (let rep = 0; rep < reps; rep += 1) {
    const started = performance.now();
    const result = await fn();
    runs.push({ ...result, ms: Math.round((performance.now() - started) * 100) / 100 });
  }
  const times = runs.map((run) => run.ms);
  return { runs, medianMs: median(times), minMs: Math.min(...times), maxMs: Math.max(...times) };
}

async function measureWithReader(
  makeReader: () => (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  fn: (
    call: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  ) => Promise<Measured>,
  reps: number,
) {
  return await measure(async () => {
    const call = makeReader();
    return await fn(call);
  }, reps);
}

describe.skipIf(!ENABLED)("workboard atlas service measurement", () => {
  it("measures old list against the compact reads with the same synthetic dataset", async () => {
    const output: Record<string, unknown> = {
      generatedAt: new Date().toISOString(),
      node: process.version,
      reps: REPS,
      synthetic: {
        commentsPerCard: 4,
        commentBodyChars: 220,
        proofEntriesPerCard: 3,
        artifactsPerCard: 0,
        attachmentsPerCard: 0,
        linksPerCard: 0,
        askKinds: 0,
        createdByCards: 0,
        decisionCount: 2,
        decisionPosition: "last two positions",
        boards: 8,
      },
      results: [],
    };
    for (const count of COUNTS) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-atlas-measure-"));
      const dbPath = path.join(dir, "workboard.sqlite");
      let store: WorkboardStore | undefined;
      let closeStores: (() => Promise<void>) | undefined;
      try {
        const seeded = seedDatabase(dbPath, count);
        const stores = createKernelStores(dbPath);
        closeStores = async () => {
          await stores.close();
        };
        store = new WorkboardStore(stores.cards, stores);
        // A fresh store instance per sample clears the existing listCards cache, so old and
        // new paths see the same cold-read conditions (no warm cache carried between runs).
        const makeReader = () => {
          const readerStore = new WorkboardStore(stores.cards, stores);
          const { api, invoke } = createGatewayMethodCapture();
          registerWorkboardGatewayMethods({
            api,
            store: readerStore,
            openReview: { enabled: () => false },
          });
          return async (method: string, params: Record<string, unknown> = {}) => {
            const respond = await invoke(method, params);
            const [ok, data, error] = respond.mock.calls[0] ?? [];
            if (!ok) {
              throw new Error(`${method} failed: ${JSON.stringify(error)}`);
            }
            return data;
          };
        };
        const json = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

        const oldPage = await measureWithReader(
          makeReader,
          async (read) => {
            const data = (await read("workboard.cards.list", {})) as { cards: unknown[] };
            return { calls: 1, bytes: json(data), extra: { cards: data.cards.length } };
          },
          REPS,
        );

        const newPage = await measureWithReader(
          makeReader,
          async (read) => {
            const data = (await read("workboard.cards.overview", {
              limit: 100,
            })) as WorkboardCardSummaryPage;
            return { calls: 1, bytes: json(data), extra: { cards: data.cards.length } };
          },
          REPS,
        );

        const traverseOld = async (
          read: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
        ): Promise<
          Measured & {
            cards: Array<{
              id: string;
              status: string;
              labels: string[];
              metadata?: { archivedAt?: number };
            }>;
          }
        > => {
          let totalBytes = 0;
          let calls = 0;
          let cards: Array<{
            id: string;
            status: string;
            labels: string[];
            metadata?: { archivedAt?: number };
          }> = [];
          let after: unknown;
          for (;;) {
            const data = (await read(
              "workboard.cards.list",
              after === undefined ? {} : { after },
            )) as { cards: typeof cards; nextCursor?: unknown };
            calls += 1;
            totalBytes += json(data);
            cards = cards.concat(data.cards);
            after = data.nextCursor;
            if (!after) {
              break;
            }
          }
          return { calls, bytes: totalBytes, cards };
        };
        const oldTraverse = await measureWithReader(
          makeReader,
          async (read) => {
            const result = await traverseOld(read);
            return {
              calls: result.calls,
              bytes: result.bytes,
              extra: { cards: result.cards.length },
            };
          },
          REPS,
        );

        const traverseNew = async (
          read: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
        ): Promise<Measured & { cards: Array<{ id: string }> }> => {
          let totalBytes = 0;
          let calls = 0;
          let cards: Array<{ id: string }> = [];
          let after: unknown;
          for (;;) {
            const data = (await read(
              "workboard.cards.overview",
              after === undefined ? { limit: 100 } : { limit: 100, after },
            )) as WorkboardCardSummaryPage;
            calls += 1;
            totalBytes += json(data);
            cards = cards.concat(data.cards);
            after = data.nextCursor;
            if (!after) {
              break;
            }
          }
          return { calls, bytes: totalBytes, cards };
        };
        const newTraverse = await measureWithReader(
          makeReader,
          async (read) => {
            const result = await traverseNew(read);
            return {
              calls: result.calls,
              bytes: result.bytes,
              extra: { cards: result.cards.length },
            };
          },
          REPS,
        );

        const oldDecisions = await measureWithReader(
          makeReader,
          async (read) => {
            const result = await traverseOld(read);
            const offers = result.cards.filter(
              (card) =>
                card.status === "blocked" &&
                card.metadata?.archivedAt == null &&
                card.labels.some((label) => label.trim().toLowerCase() === "decision"),
            );
            return {
              calls: result.calls,
              bytes: result.bytes,
              extra: { offers: offers.length, ids: offers.map((card) => card.id).toSorted() },
            };
          },
          REPS,
        );

        const newDecisions = await measureWithReader(
          makeReader,
          async (read) => {
            const data = (await read(
              "workboard.cards.decisions",
              {},
            )) as WorkboardDecisionListResult;
            return {
              calls: 1,
              bytes: json(data),
              extra: {
                offers: data.cards.length,
                total: data.total,
                ids: data.cards.map((card) => card.id).toSorted(),
              },
            };
          },
          REPS,
        );

        const oldDetail = await measureWithReader(
          makeReader,
          async (read) => {
            let totalBytes = 0;
            let calls = 0;
            let after: unknown;
            let found = false;
            for (;;) {
              const data = (await read(
                "workboard.cards.list",
                after === undefined ? {} : { after },
              )) as { cards: Array<{ id: string }>; nextCursor?: unknown };
              calls += 1;
              totalBytes += json(data);
              if (data.cards.some((card) => card.id === seeded.targetId)) {
                found = true;
                break;
              }
              after = data.nextCursor;
              if (!after) {
                break;
              }
            }
            return { calls, bytes: totalBytes, extra: { found } };
          },
          REPS,
        );

        const newDetail = await measureWithReader(
          makeReader,
          async (read) => {
            const data = (await read("workboard.cards.detail", {
              id: seeded.targetId,
            })) as WorkboardCardDetailResult;
            return {
              calls: 1,
              bytes: json(data),
              extra: {
                id: data.card.id,
                links: data.card.links.length,
                choices: data.card.choices.options.length,
              },
            };
          },
          REPS,
        );

        const decisionIds = seeded.decisionIds;
        expect(oldDecisions.runs.at(-1)?.extra?.ids).toEqual(decisionIds);
        expect(newDecisions.runs.at(-1)?.extra?.ids).toEqual(decisionIds);
        expect(oldDecisions.runs.at(-1)?.extra?.offers).toBe(2);
        expect(newDecisions.runs.at(-1)?.extra?.offers).toBe(2);

        const result = {
          cards: count,
          old: {
            overviewPage: oldPage,
            overviewTraverse: oldTraverse,
            decisionsScan: oldDecisions,
            detailLookup: oldDetail,
          },
          new: {
            overviewPage: newPage,
            overviewTraverse: newTraverse,
            decisions: newDecisions,
            detail: newDetail,
          },
          comparison: {
            overviewPageBytesRatio:
              Math.round((oldPage.runs[0]!.bytes / newPage.runs[0]!.bytes) * 100) / 100,
            overviewTraverseBytesRatio:
              Math.round((oldTraverse.runs[0]!.bytes / newTraverse.runs[0]!.bytes) * 100) / 100,
            decisionsCallsRatio: oldDecisions.runs[0]!.calls / newDecisions.runs[0]!.calls,
            decisionsBytesRatio:
              Math.round((oldDecisions.runs[0]!.bytes / newDecisions.runs[0]!.bytes) * 100) / 100,
            detailCallsRatio: oldDetail.runs[0]!.calls / newDetail.runs[0]!.calls,
            detailBytesRatio:
              Math.round((oldDetail.runs[0]!.bytes / newDetail.runs[0]!.bytes) * 100) / 100,
          },
        };
        (output.results as unknown[]).push(result);
        console.log(
          JSON.stringify({
            cards: count,
            old: {
              overviewPage: oldPage.medianMs,
              overviewTraverse: oldTraverse.medianMs,
              decisions: oldDecisions.medianMs,
              detail: oldDetail.medianMs,
            },
            new: {
              overviewPage: newPage.medianMs,
              overviewTraverse: newTraverse.medianMs,
              decisions: newDecisions.medianMs,
              detail: newDetail.medianMs,
            },
            comparison: result.comparison,
          }),
        );
      } finally {
        await store?.close();
        await closeStores?.();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    const outPath = process.env.OPENCLAW_ATLAS_MEASURE_OUT;
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
    }
  }, 900_000);
});
