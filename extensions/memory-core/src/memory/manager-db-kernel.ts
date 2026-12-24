import type { DatabaseSync } from "node:sqlite";
import {
  dropMemoryChunkFtsTriggers,
  dropMemoryPathFtsTriggers,
  ensureMemoryChunkFtsTriggers,
  ensureMemoryPathFtsTriggers,
  MEMORY_CHUNK_FTS_TRIGGER_DEFINITIONS,
  MEMORY_INDEX_CHUNKS_TABLE,
  MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE,
  MEMORY_INDEX_PATHS_FTS_TABLE,
  MEMORY_INDEX_FTS_TABLE,
  MEMORY_INDEX_SOURCES_TABLE,
  MEMORY_PATH_FTS_TRIGGER_DEFINITIONS,
  rebuildMemoryChunkFts,
  stageMemoryIndexSchemaExtension,
} from "openclaw/plugin-sdk/memory-core-host-engine-schema";
import { runSqliteImmediateTransactionSync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { advanceMemoryIndexRevision } from "../memory-index-revision.worker.js";
import type { MemoryPublicationSchema } from "./manager-publication-task.js";
import { MEMORY_PUBLICATION_PENDING_META_KEY } from "./manager-retrieval-read.js";
import { markMemoryVectorIndexClean } from "./manager-vector-rebuild-state.js";

const MEMORY_REINDEX_SCHEMA = "memory_reindex";
export const MEMORY_INDEX_STATE_ID = 1;

export function readMemoryDatabaseRevision(db: DatabaseSync): number {
  const row = db
    .prepare("SELECT revision FROM memory_index_state WHERE id = ?")
    .get(MEMORY_INDEX_STATE_ID);
  if (typeof row?.revision !== "number" || !Number.isSafeInteger(row.revision)) {
    throw new Error("Memory index revision is missing or invalid");
  }
  return row.revision;
}

export class MemoryIndexRevisionConflictError extends Error {
  override name = "MemoryIndexRevisionConflictError";
}

export type MemoryDatabasePublicationPlan = { mode: "incremental" | "full" };
export type MemoryDatabaseChunkBatchKind =
  | "chunks-delete"
  | "chunks-insert"
  | "vector-delete"
  | "vector-insert";
export type MemoryDatabaseChunkBatchResult = {
  done: boolean;
  nextCursor: string | null;
  revision: number;
  changed: number;
};

const VECTOR_TABLE_NAME = "memory_index_chunks_vec";

function assertExpectedRevision(db: DatabaseSync, expectedRevision: number): number {
  const liveRevision = readMemoryDatabaseRevision(db);
  if (liveRevision !== expectedRevision) {
    throw new MemoryIndexRevisionConflictError(
      `Memory index changed while memory publication was building ` +
        `(expected revision ${expectedRevision}, found ${liveRevision}); retry the full reindex.`,
    );
  }
  return liveRevision;
}

function markMemoryPublicationPending(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO main.memory_index_meta (key, value) VALUES (?, '1')
     ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  ).run(MEMORY_PUBLICATION_PENDING_META_KEY);
}

function clearMemoryPublicationPending(db: DatabaseSync): void {
  db.prepare("DELETE FROM main.memory_index_meta WHERE key = ?").run(
    MEMORY_PUBLICATION_PENDING_META_KEY,
  );
}

function normalizeSchemaSql(sql: string | null | undefined): string {
  return (sql ?? "")
    .replace(/^\s*CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/iu, "CREATE TABLE ")
    .replace(
      /^\s*CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:main|temp)\.)?/iu,
      "CREATE TRIGGER ",
    )
    .replace(/["`]/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/;\s*$/u, "")
    .trim()
    .toLowerCase();
}

function readMainTableSql(db: DatabaseSync, name: string): string | null {
  const row = db
    .prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?")
    .get(name);
  return typeof row?.sql === "string" ? row.sql : null;
}

function readAttachedTableSql(db: DatabaseSync, name: string): string | null {
  const row = db
    .prepare(
      `SELECT sql FROM ${MEMORY_REINDEX_SCHEMA}.sqlite_schema WHERE type = 'table' AND name = ?`,
    )
    .get(name);
  return typeof row?.sql === "string" ? row.sql : null;
}

function readMetaValue(db: DatabaseSync, schema: string, key: string): string | null {
  const row = db.prepare(`SELECT value FROM ${schema}.memory_index_meta WHERE key = ?`).get(key);
  return typeof row?.value === "string" ? row.value : null;
}

function readProviderIdentity(value: string | null): string | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    return JSON.stringify([
      parsed.provider ?? null,
      parsed.model ?? null,
      parsed.providerKey ?? null,
      parsed.vectorDims ?? null,
      parsed.chunkingVersion ?? null,
      parsed.embeddingInputFormatVersion ?? null,
      parsed.ftsTokenizer ?? null,
      parsed.provenanceVersion ?? null,
    ]);
  } catch {
    return null;
  }
}

function triggersMatch(
  db: DatabaseSync,
  definitions: readonly { name: string; sql: string }[],
): boolean {
  const rows = db
    .prepare(
      `SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND name IN (${definitions
        .map(() => "?")
        .join(", ")})`,
    )
    .all(...definitions.map(({ name }) => name)) as Array<{ name?: unknown; sql?: unknown }>;
  const byName = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.name === "string" && typeof row.sql === "string") {
      byName.set(row.name, row.sql);
    }
  }
  return definitions.every(
    ({ name, sql }) =>
      normalizeSchemaSql(byName.get(name)) ===
      normalizeSchemaSql(sql.replace(`main.${name}`, name)),
  );
}

function initializePublicationTransaction(params: MemoryDatabasePublication): void {
  params.onBegin?.();
}

/**
 * Decide whether a shadow publication can replace only changed chunk rows.
 * Chunk ids include source/path/span/content-hash/model, so text changes arrive as
 * delete+insert pairs. Rows sharing an id keep their stored embedding and updated_at;
 * the provider identity and schema fences above are what make that reuse safe.
 */
function decidePublicationPlan(
  db: DatabaseSync,
  params: MemoryDatabasePublication,
): MemoryDatabasePublicationPlan {
  // A pending marker means an earlier incremental publication did not reach its
  // finish transaction. Rebuild atomically instead of continuing from a mixed index.
  if (readMetaValue(db, "main", MEMORY_PUBLICATION_PENDING_META_KEY) !== null) {
    return { mode: "full" };
  }
  const liveMeta = readMetaValue(db, "main", params.metaKey);
  const shadowMeta = readMetaValue(db, MEMORY_REINDEX_SCHEMA, params.metaKey);
  const liveIdentity = readProviderIdentity(liveMeta);
  const shadowIdentity = readProviderIdentity(shadowMeta);
  if (!liveIdentity || !shadowIdentity || liveIdentity !== shadowIdentity) {
    return { mode: "full" };
  }
  if (Boolean(params.sourceSchema.fts) !== Boolean(params.sourceSchema.paths)) {
    return { mode: "full" };
  }
  if (params.sourceSchema.fts && params.sourceSchema.paths) {
    const liveBody = readMainTableSql(db, MEMORY_INDEX_FTS_TABLE);
    const livePaths = readMainTableSql(db, MEMORY_INDEX_PATHS_FTS_TABLE);
    if (
      normalizeSchemaSql(liveBody) !== normalizeSchemaSql(params.sourceSchema.fts) ||
      normalizeSchemaSql(livePaths) !== normalizeSchemaSql(params.sourceSchema.paths) ||
      !triggersMatch(db, [
        ...MEMORY_CHUNK_FTS_TRIGGER_DEFINITIONS,
        ...MEMORY_PATH_FTS_TRIGGER_DEFINITIONS,
      ])
    ) {
      return { mode: "full" };
    }
    if (
      readAttachedTableSql(db, MEMORY_INDEX_FTS_TABLE) === null ||
      readAttachedTableSql(db, MEMORY_INDEX_PATHS_FTS_TABLE) === null
    ) {
      return { mode: "full" };
    }
  } else if (
    readMainTableSql(db, MEMORY_INDEX_FTS_TABLE) !== null ||
    readMainTableSql(db, MEMORY_INDEX_PATHS_FTS_TABLE) !== null
  ) {
    return { mode: "full" };
  }
  if (params.sourceSchema.vector) {
    const liveVector = readMainTableSql(db, VECTOR_TABLE_NAME);
    if (
      normalizeSchemaSql(liveVector) !== normalizeSchemaSql(params.sourceSchema.vector) ||
      readAttachedTableSql(db, VECTOR_TABLE_NAME) === null
    ) {
      return { mode: "full" };
    }
  } else if (
    readMainTableSql(db, VECTOR_TABLE_NAME) !== null ||
    readAttachedTableSql(db, VECTOR_TABLE_NAME) !== null
  ) {
    return { mode: "full" };
  }
  return { mode: "incremental" };
}

/**
 * Choose between an incremental chunk-delta publication and the single-transaction full replace.
 * Runs in one short admitted transaction so revision and schema facts are read consistently.
 */
export function planMemoryDatabasePublication(
  params: MemoryDatabasePublication,
): MemoryDatabasePublicationPlan {
  params.targetDb.prepare(`ATTACH DATABASE ? AS ${MEMORY_REINDEX_SCHEMA}`).run(params.sourcePath);
  try {
    return runSqliteImmediateTransactionSync(
      params.targetDb,
      () => {
        initializePublicationTransaction(params);
        assertExpectedRevision(params.targetDb, params.expectedRevision);
        stageMemoryIndexSchemaExtension(params.targetDb, {
          ftsAvailable: Boolean(params.sourceSchema.fts && params.sourceSchema.paths),
        });
        const plan = decidePublicationPlan(params.targetDb, params);
        if (plan.mode === "incremental") {
          // Persist recovery intent in the same plan transaction that authorizes writes.
          markMemoryPublicationPending(params.targetDb);
        }
        return plan;
      },
      { withCommit: params.withCommit },
    );
  } finally {
    params.targetDb.exec(`DETACH DATABASE ${MEMORY_REINDEX_SCHEMA}`);
  }
}

function replaceMemoryVectorTable(db: DatabaseSync, createSql: string | null): void {
  const tableName = "memory_index_chunks_vec";
  if (!createSql) {
    // A vector-disabled connection may not have sqlite-vec loaded and cannot
    // drop an old virtual table. Missing vector metadata forces a strict
    // rebuild before that table can be queried again.
    try {
      db.exec(`DROP TABLE IF EXISTS main.${tableName}`);
    } catch {
      // Without sqlite-vec, retaining the unused virtual table is intentional.
    }
    return;
  }
  db.exec(`DROP TABLE IF EXISTS main.${tableName}`);
  db.exec(createSql);
  db.exec(
    `INSERT INTO main.${tableName} (id, embedding) ` +
      `SELECT id, embedding FROM ${MEMORY_REINDEX_SCHEMA}.${tableName}`,
  );
}

/** The native publication owner receives prepared connection and source facts. */
type MemoryDatabasePublication = {
  targetDb: DatabaseSync;
  sourcePath: string;
  sourceSchema: MemoryPublicationSchema;
  metaKey: string;
  expectedRevision: number;
  onBegin?: () => void;
  withCommit?: (commit: () => void) => void;
  vectorIndexComplete?: boolean;
};

/** The admitted connection owns ATTACH, atomic replacement, COMMIT and DETACH. */
export function publishMemoryDatabaseTables(params: MemoryDatabasePublication): void {
  // Admission precedes ATTACH; no shadow attachment or transaction crosses an await.
  params.targetDb.prepare(`ATTACH DATABASE ? AS ${MEMORY_REINDEX_SCHEMA}`).run(params.sourcePath);
  try {
    runSqliteImmediateTransactionSync(
      params.targetDb,
      () => {
        params.onBegin?.();
        const liveRevision = readMemoryDatabaseRevision(params.targetDb);
        if (liveRevision !== params.expectedRevision) {
          throw new MemoryIndexRevisionConflictError(
            `Memory index changed while full reindex was building ` +
              `(expected revision ${params.expectedRevision}, found ${liveRevision}); retry the full reindex.`,
          );
        }
        const ftsSchemas = [
          [MEMORY_INDEX_FTS_TABLE, params.sourceSchema.fts],
          [MEMORY_INDEX_PATHS_FTS_TABLE, params.sourceSchema.paths],
        ] as const;
        stageMemoryIndexSchemaExtension(params.targetDb, {
          ftsAvailable: Boolean(params.sourceSchema.fts && params.sourceSchema.paths),
        });
        // Bulk source replacement must not fire one FTS5 scan per old row.
        // Restore the schema-owned triggers only after the derived table is replaced.
        dropMemoryPathFtsTriggers(params.targetDb);
        dropMemoryChunkFtsTriggers(params.targetDb);
        params.targetDb
          .prepare("DELETE FROM main.memory_index_meta WHERE key = ?")
          .run(params.metaKey);
        params.targetDb
          .prepare(
            `INSERT INTO main.memory_index_meta (key, value)
           SELECT key, value FROM ${MEMORY_REINDEX_SCHEMA}.memory_index_meta WHERE key = ?`,
          )
          .run(params.metaKey);

        params.targetDb.exec(
          Object.entries({
            memory_index_sources: "id, path, source, hash, mtime, size",
            memory_index_chunks:
              "chunk_rowid, id, path, source, start_line, end_line, hash, model, text, embedding, updated_at",
            [MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE]:
              "chunk_id, importance, triggers, project_key",
            memory_index_chunk_provenance:
              "chunk_id, origin_class, session_kind, observed_at, supersedes_key",
          })
            .map(
              ([table, columns]) =>
                `DELETE FROM main.${table};\n` +
                `INSERT INTO main.${table} (${columns})\n` +
                `SELECT ${columns} FROM ${MEMORY_REINDEX_SCHEMA}.${table};`,
            )
            .join("\n"),
        );

        for (const [table, createSql] of ftsSchemas) {
          params.targetDb.exec(`DROP TABLE IF EXISTS main.${table}`);
          if (!createSql) {
            continue;
          }
          params.targetDb.exec(createSql);
          if (table === MEMORY_INDEX_FTS_TABLE) {
            rebuildMemoryChunkFts(params.targetDb, table, { fresh: true });
            ensureMemoryChunkFtsTriggers(params.targetDb);
          } else {
            // Rebuild from the copied stable source ids while row triggers are suspended.
            params.targetDb.exec(
              `INSERT INTO main.${MEMORY_INDEX_PATHS_FTS_TABLE} (rowid, path, source) ` +
                `SELECT id, path, source FROM main.memory_index_sources`,
            );
          }
        }
        if (params.sourceSchema.paths) {
          ensureMemoryPathFtsTriggers(params.targetDb);
        }
        replaceMemoryVectorTable(params.targetDb, params.sourceSchema.vector);
        if (params.vectorIndexComplete) {
          markMemoryVectorIndexClean(params.targetDb);
        }
        clearMemoryPublicationPending(params.targetDb);
        advanceMemoryIndexRevision(params.targetDb);
      },
      { withCommit: params.withCommit },
    );
  } finally {
    params.targetDb.exec(`DETACH DATABASE ${MEMORY_REINDEX_SCHEMA}`);
  }
}

type MemoryDatabaseChunkBatch = MemoryDatabasePublication & {
  kind: MemoryDatabaseChunkBatchKind;
  cursor: string | null;
  limit: number;
};

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function selectBatchChunkIds(
  db: DatabaseSync,
  kind: MemoryDatabaseChunkBatchKind,
  cursor: string | null,
  limit: number,
): string[] {
  const chunkDelete = `SELECT m.id AS id FROM main.${MEMORY_INDEX_CHUNKS_TABLE} AS m
         LEFT JOIN ${MEMORY_REINDEX_SCHEMA}.${MEMORY_INDEX_CHUNKS_TABLE} AS s ON s.id = m.id
         WHERE s.id IS NULL AND (? IS NULL OR m.id > ?)
         ORDER BY m.id ASC LIMIT ?`;
  const chunkInsert = `SELECT s.id AS id FROM ${MEMORY_REINDEX_SCHEMA}.${MEMORY_INDEX_CHUNKS_TABLE} AS s
         LEFT JOIN main.${MEMORY_INDEX_CHUNKS_TABLE} AS m ON m.id = s.id
         WHERE m.id IS NULL AND (? IS NULL OR s.id > ?)
         ORDER BY s.id ASC LIMIT ?`;
  // vec0 virtual tables have no query planner; id-only membership scans stay bounded while
  // joining the vector payloads would scan every full embedding row.
  const vectorDelete = `SELECT id FROM main.${VECTOR_TABLE_NAME}
         WHERE id NOT IN (SELECT id FROM ${MEMORY_REINDEX_SCHEMA}.${VECTOR_TABLE_NAME})
           AND (? IS NULL OR id > ?)
         ORDER BY id ASC LIMIT ?`;
  const vectorInsert = `SELECT id FROM ${MEMORY_REINDEX_SCHEMA}.${VECTOR_TABLE_NAME}
         WHERE id NOT IN (SELECT id FROM main.${VECTOR_TABLE_NAME})
           AND (? IS NULL OR id > ?)
         ORDER BY id ASC LIMIT ?`;
  const sql =
    kind === "chunks-delete"
      ? chunkDelete
      : kind === "chunks-insert"
        ? chunkInsert
        : kind === "vector-delete"
          ? vectorDelete
          : vectorInsert;
  const rows = db.prepare(sql).all(cursor, cursor, limit) as Array<{ id?: unknown }>;
  return rows.flatMap((row) => (typeof row.id === "string" ? [row.id] : []));
}

function deleteChunkBatch(db: DatabaseSync, ids: readonly string[]): void {
  if (ids.length === 0) {
    return;
  }
  const clause = placeholders(ids.length);
  db.prepare(
    `DELETE FROM main.${MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE} WHERE chunk_id IN (${clause})`,
  ).run(...ids);
  db.prepare(`DELETE FROM main.memory_index_chunk_provenance WHERE chunk_id IN (${clause})`).run(
    ...ids,
  );
  if (readMainTableSql(db, VECTOR_TABLE_NAME) !== null) {
    db.prepare(`DELETE FROM main.${VECTOR_TABLE_NAME} WHERE id IN (${clause})`).run(...ids);
  }
  // Trigger-maintained body FTS rows are removed by the delete trigger.
  db.prepare(`DELETE FROM main.${MEMORY_INDEX_CHUNKS_TABLE} WHERE id IN (${clause})`).run(...ids);
}

function insertChunkBatch(db: DatabaseSync, ids: readonly string[], vectorEnabled: boolean): void {
  if (ids.length === 0) {
    return;
  }
  const clause = placeholders(ids.length);
  db.prepare(
    `INSERT INTO main.${MEMORY_INDEX_CHUNKS_TABLE}
       (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
     SELECT id, path, source, start_line, end_line, hash, model, text, embedding, updated_at
     FROM ${MEMORY_REINDEX_SCHEMA}.${MEMORY_INDEX_CHUNKS_TABLE}
     WHERE id IN (${clause})`,
  ).run(...ids);
  if (vectorEnabled) {
    db.prepare(
      `INSERT INTO main.${VECTOR_TABLE_NAME} (id, embedding)
       SELECT id, embedding FROM ${MEMORY_REINDEX_SCHEMA}.${VECTOR_TABLE_NAME}
       WHERE id IN (${clause})`,
    ).run(...ids);
  }
  db.prepare(
    `INSERT OR REPLACE INTO main.${MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE}
       (chunk_id, importance, triggers, project_key)
     SELECT chunk_id, importance, triggers, project_key
     FROM ${MEMORY_REINDEX_SCHEMA}.${MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE}
     WHERE chunk_id IN (${clause})`,
  ).run(...ids);
  db.prepare(
    `INSERT OR REPLACE INTO main.memory_index_chunk_provenance
       (chunk_id, origin_class, session_kind, observed_at, supersedes_key)
     SELECT chunk_id, origin_class, session_kind, observed_at, supersedes_key
     FROM ${MEMORY_REINDEX_SCHEMA}.memory_index_chunk_provenance
     WHERE chunk_id IN (${clause})`,
  ).run(...ids);
}

function deleteVectorBatch(db: DatabaseSync, ids: readonly string[]): void {
  if (ids.length === 0) {
    return;
  }
  db.prepare(`DELETE FROM main.${VECTOR_TABLE_NAME} WHERE id IN (${placeholders(ids.length)})`).run(
    ...ids,
  );
}

function insertVectorBatch(db: DatabaseSync, ids: readonly string[]): void {
  if (ids.length === 0) {
    return;
  }
  db.prepare(
    `INSERT INTO main.${VECTOR_TABLE_NAME} (id, embedding)
     SELECT id, embedding FROM ${MEMORY_REINDEX_SCHEMA}.${VECTOR_TABLE_NAME}
     WHERE id IN (${placeholders(ids.length)})`,
  ).run(...ids);
}

/**
 * Apply one bounded chunk-id delta in its own admitted transaction. Callers repeat with the
 * returned revision/cursor until done; unchanged rows never enter a write transaction.
 */
export function publishMemoryDatabaseChunkBatch(
  params: MemoryDatabaseChunkBatch,
): MemoryDatabaseChunkBatchResult {
  if (!Number.isSafeInteger(params.limit) || params.limit <= 0) {
    throw new Error(
      `Memory publication batch limit must be a positive safe integer (got ${String(params.limit)})`,
    );
  }
  params.targetDb.prepare(`ATTACH DATABASE ? AS ${MEMORY_REINDEX_SCHEMA}`).run(params.sourcePath);
  try {
    return runSqliteImmediateTransactionSync(
      params.targetDb,
      () => {
        initializePublicationTransaction(params);
        assertExpectedRevision(params.targetDb, params.expectedRevision);
        const ids = selectBatchChunkIds(params.targetDb, params.kind, params.cursor, params.limit);
        if (params.kind === "chunks-delete") {
          deleteChunkBatch(params.targetDb, ids);
        } else if (params.kind === "chunks-insert") {
          insertChunkBatch(params.targetDb, ids, Boolean(params.sourceSchema.vector));
        } else if (params.kind === "vector-delete") {
          deleteVectorBatch(params.targetDb, ids);
        } else {
          insertVectorBatch(params.targetDb, ids);
        }
        if (ids.length > 0) {
          advanceMemoryIndexRevision(params.targetDb);
        }
        return {
          done: ids.length < params.limit,
          nextCursor: ids.length > 0 ? ids[ids.length - 1]! : params.cursor,
          revision: readMemoryDatabaseRevision(params.targetDb),
          changed: ids.length,
        };
      },
      { withCommit: params.withCommit },
    );
  } finally {
    params.targetDb.exec(`DETACH DATABASE ${MEMORY_REINDEX_SCHEMA}`);
  }
}

/** Publish the small shared tables and metadata after all chunk batches settled. */
export function finishMemoryDatabasePublication(params: MemoryDatabasePublication): void {
  params.targetDb.prepare(`ATTACH DATABASE ? AS ${MEMORY_REINDEX_SCHEMA}`).run(params.sourcePath);
  try {
    runSqliteImmediateTransactionSync(
      params.targetDb,
      () => {
        initializePublicationTransaction(params);
        assertExpectedRevision(params.targetDb, params.expectedRevision);
        const db = params.targetDb;
        db.prepare(`DELETE FROM main.${MEMORY_INDEX_SOURCES_TABLE}`).run();
        db.prepare(
          `INSERT INTO main.${MEMORY_INDEX_SOURCES_TABLE} (id, path, source, hash, mtime, size)
           SELECT id, path, source, hash, mtime, size
           FROM ${MEMORY_REINDEX_SCHEMA}.${MEMORY_INDEX_SOURCES_TABLE}`,
        ).run();
        db.prepare(`DELETE FROM main.${MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE}`).run();
        db.prepare(
          `INSERT INTO main.${MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE}
             (chunk_id, importance, triggers, project_key)
           SELECT chunk_id, importance, triggers, project_key
           FROM ${MEMORY_REINDEX_SCHEMA}.${MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE}`,
        ).run();
        db.prepare(`DELETE FROM main.memory_index_chunk_provenance`).run();
        db.prepare(
          `INSERT INTO main.memory_index_chunk_provenance
             (chunk_id, origin_class, session_kind, observed_at, supersedes_key)
           SELECT chunk_id, origin_class, session_kind, observed_at, supersedes_key
           FROM ${MEMORY_REINDEX_SCHEMA}.memory_index_chunk_provenance`,
        ).run();
        db.prepare("DELETE FROM main.memory_index_meta WHERE key = ?").run(params.metaKey);
        db.prepare(
          `INSERT INTO main.memory_index_meta (key, value)
           SELECT key, value FROM ${MEMORY_REINDEX_SCHEMA}.memory_index_meta WHERE key = ?`,
        ).run(params.metaKey);
        if (params.vectorIndexComplete) {
          markMemoryVectorIndexClean(db);
        }
        clearMemoryPublicationPending(db);
        advanceMemoryIndexRevision(db);
      },
      { withCommit: params.withCommit },
    );
  } finally {
    params.targetDb.exec(`DETACH DATABASE ${MEMORY_REINDEX_SCHEMA}`);
  }
}
