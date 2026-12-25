// Archive and restore in exactly the layout the external cleanup script
// (workspace/ops/openreview-hygiene.py) writes, so both tools read each other's work:
//   <root>/archive/<UTC YYYY-MM-DD>/documents/<id>   (on collision <id>-<HHMMSS>)
//   <root>/archive/<day>/manifest.json               {"archived":[{id,name,createdAt,reason,archivedAt,record}]}
//   <root>/archive/<day>/index-before-<YYYYMMDDTHHMMSSZ>.json
// Nothing is deleted: a document moves, its index record travels in the manifest, and a
// restore moves it back and marks the manifest entry with `restoredAt`. Every
// read-modify-write runs under the script's exclusive flock on <root>/.hygiene.lock.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DocReviewError } from "./errors.js";
import { updateIndex, withFileQueue } from "./index-file.js";
import type { DocumentRecord } from "./store.js";

export type ArchiveManifestEntry = {
  id: string;
  name?: string;
  createdAt?: string;
  reason: string;
  archivedAt: string;
  record: DocumentRecord;
  restoredAt?: string;
};

export type ArchivedDocument = {
  id: string;
  name: string;
  format?: string;
  createdAt?: string;
  archivedAt: string;
  reason: string;
};

const LOCK_TIMEOUT_SECONDS = 30;
let flockMissingWarned = false;

/** Absent is undefined; any other read error stops the operation before it writes. */
async function readJson<T>(file: string): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  return JSON.parse(raw) as T;
}

/** Same shape as the script's atomic_write_json: two-space indent and a trailing newline. */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${randomUUID()}`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await fs.rename(temporary, file);
}

async function exists(file: string): Promise<boolean> {
  return fs
    .stat(file)
    .then(() => true)
    .catch(() => false);
}

/**
 * Holds the script's exclusive lock while `run` works. Node has no flock, so a child
 * `flock` process holds it and lets go when its stdin closes. A timeout changes nothing.
 * Without the `flock` program the work is refused if another user of the lock exists.
 */
export async function withHygieneLock<T>(
  root: string,
  run: () => Promise<T>,
  options: { timeoutSeconds?: number; log?: (message: string) => void } = {},
): Promise<T> {
  const lockPath = path.join(root, ".hygiene.lock");
  await fs.mkdir(root, { recursive: true });
  const timeout = options.timeoutSeconds ?? LOCK_TIMEOUT_SECONDS;
  const child = spawn(
    "flock",
    ["-x", "-w", String(timeout), lockPath, "sh", "-c", "echo locked; read _"],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const held = await new Promise<"locked" | "missing" | "timeout">((resolve) => {
    let settled = false;
    const settle = (value: "locked" | "missing" | "timeout") => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString("utf8").includes("locked")) {
        settle("locked");
      }
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      settle(error.code === "ENOENT" ? "missing" : "timeout"),
    );
    child.on("exit", () => settle("timeout"));
  });
  if (held === "missing") {
    if (await exists(lockPath)) {
      // Someone else uses the lock (the cleanup script) and we cannot take it: fail closed.
      throw new DocReviewError(
        "invalid-input",
        "the archive lock cannot be taken (flock is not installed); nothing was changed",
      );
    }
    if (!flockMissingWarned) {
      flockMissingWarned = true;
      options.log?.("flock is not installed; archive and restore serialize only in this process");
    }
    return run();
  }
  if (held === "timeout") {
    child.kill();
    throw new DocReviewError(
      "invalid-input",
      `the archive is busy (cleanup running); nothing was changed, try again in a moment`,
    );
  }
  try {
    return await run();
  } finally {
    child.stdin.end();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
      setTimeout(() => {
        child.kill();
        resolve();
      }, 2000).unref();
    });
  }
}

function dayDir(root: string, at: Date): string {
  return path.join(root, "archive", at.toISOString().slice(0, 10));
}

function compactStamp(at: Date): string {
  return at
    .toISOString()
    .replace(/\.\d{3}Z$/u, "Z")
    .replace(/[-:]/gu, "");
}

type IndexFile = { version?: number; documents?: DocumentRecord[] };

/** Moves documents out of the index into today's archive directory. Repeatable after a crash. */
export async function archiveDocuments(
  root: string,
  entries: readonly { id: string; reason: string }[],
  at: Date,
): Promise<{ archived: ArchivedDocument[] }> {
  const indexFile = path.join(root, "index.json");
  const index = (await readJson<IndexFile>(indexFile)) ?? { version: 1, documents: [] };
  const documents = index.documents ?? [];
  const wanted = new Map(entries.map((entry) => [entry.id, entry.reason]));
  const moving = documents.filter((document) => wanted.has(document.id));
  if (moving.length === 0) {
    return { archived: [] };
  }
  const day = dayDir(root, at);
  await fs.mkdir(path.join(day, "documents"), { recursive: true });
  await writeJsonAtomic(path.join(day, `index-before-${compactStamp(at)}.json`), index);
  const manifestFile = path.join(day, "manifest.json");
  const manifestEntries: ArchiveManifestEntry[] = [];
  const archivedAt = at.toISOString();
  const archived: ArchivedDocument[] = [];
  for (const document of moving) {
    const source = path.join(root, "documents", document.id);
    let target = path.join(day, "documents", document.id);
    if (await exists(source)) {
      if (await exists(target)) {
        target = path.join(
          day,
          "documents",
          `${document.id}-${at.toISOString().slice(11, 19).replace(/:/gu, "")}`,
        );
      }
      await fs.rename(source, target);
    }
    const reason = wanted.get(document.id) ?? "owner-ui";
    manifestEntries.push({
      id: document.id,
      name: document.name,
      createdAt: document.createdAt,
      reason,
      archivedAt,
      record: document,
    });
    archived.push({
      id: document.id,
      name: document.name,
      format: document.format,
      createdAt: document.createdAt,
      archivedAt,
      reason,
    });
  }
  await withFileQueue(manifestFile, async () => {
    const manifest = (await readJson<{ archived: ArchiveManifestEntry[] }>(manifestFile)) ?? {
      archived: [],
    };
    manifest.archived.push(...manifestEntries);
    await writeJsonAtomic(manifestFile, manifest);
  });
  await updateIndex<DocumentRecord>(root, (current) =>
    current.filter((document) => !wanted.has(document.id)),
  );
  return { archived };
}

async function manifestFiles(root: string): Promise<string[]> {
  const base = path.join(root, "archive");
  const days = await fs.readdir(base, { withFileTypes: true }).catch(() => []);
  return days
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/u.test(entry.name))
    .map((entry) => path.join(base, entry.name, "manifest.json"));
}

/** Archived documents that were not restored, newest first; the last entry per id wins. */
export async function listArchived(root: string): Promise<ArchivedDocument[]> {
  const latest = new Map<string, ArchiveManifestEntry>();
  for (const file of await manifestFiles(root)) {
    const manifest = await readJson<{ archived?: ArchiveManifestEntry[] }>(file).catch(
      () => undefined,
    );
    for (const entry of manifest?.archived ?? []) {
      const previous = latest.get(entry.id);
      if (!previous || entry.archivedAt >= previous.archivedAt) {
        latest.set(entry.id, entry);
      }
    }
  }
  const index = (await readJson<IndexFile>(path.join(root, "index.json"))) ?? {};
  const active = new Set((index.documents ?? []).map((document) => document.id));
  return [...latest.values()]
    .filter((entry) => !entry.restoredAt && !active.has(entry.id))
    .map((entry) => {
      const row: ArchivedDocument = {
        id: entry.id,
        name: entry.name ?? entry.record?.name ?? entry.id,
        archivedAt: entry.archivedAt,
        reason: entry.reason,
      };
      if (entry.record?.format) {
        row.format = entry.record.format;
      }
      if (entry.createdAt) {
        row.createdAt = entry.createdAt;
      }
      return row;
    })
    .toSorted((a, b) => b.archivedAt.localeCompare(a.archivedAt));
}

/** Moves the newest unrestored archive entry of a document back. Refuses without changes on conflict. */
export async function restoreDocument(
  root: string,
  documentId: string,
  at: Date,
): Promise<{ document: DocumentRecord }> {
  let found:
    | { file: string; manifest: { archived: ArchiveManifestEntry[] }; index: number }
    | undefined;
  for (const file of await manifestFiles(root)) {
    const manifest = await readJson<{ archived: ArchiveManifestEntry[] }>(file);
    if (!manifest?.archived) {
      continue;
    }
    manifest.archived.forEach((entry, index) => {
      if (entry.id !== documentId || entry.restoredAt) {
        return;
      }
      const current = found ? found.manifest.archived[found.index] : undefined;
      if (!current || entry.archivedAt >= current.archivedAt) {
        found = { file, manifest, index };
      }
    });
  }
  if (!found) {
    throw new DocReviewError("not-found", `no archived document ${documentId}`);
  }
  const entry = found.manifest.archived[found.index]!;
  const indexFile = path.join(root, "index.json");
  const index = (await readJson<IndexFile>(indexFile)) ?? { version: 1, documents: [] };
  const documents = index.documents ?? [];
  const target = path.join(root, "documents", documentId);
  if (documents.some((document) => document.id === documentId) || (await exists(target))) {
    throw new DocReviewError(
      "invalid-input",
      `${documentId} is already in the review list; nothing was restored`,
    );
  }
  const day = path.dirname(found.file);
  const candidates = (await fs.readdir(path.join(day, "documents")).catch(() => []))
    .filter((name) => name === documentId || name.startsWith(`${documentId}-`))
    .toSorted()
    .toReversed();
  const source = candidates[0] ? path.join(day, "documents", candidates[0]) : undefined;
  if (!source) {
    throw new DocReviewError(
      "not-found",
      `the archived files of ${documentId} are missing; nothing was restored`,
    );
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.rename(source, target);
  const restoredAt = at.toISOString();
  const record = { ...entry.record };
  await updateIndex<DocumentRecord>(root, (current) => {
    if (current.some((document) => document.id === documentId)) {
      return current;
    }
    return [...current, record].toSorted(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  });
  const manifestFile = found.file;
  await withFileQueue(manifestFile, async () => {
    const manifest = (await readJson<{ archived: ArchiveManifestEntry[] }>(manifestFile)) ?? {
      archived: [],
    };
    const entryIndex = manifest.archived.findIndex(
      (candidate) => candidate.id === documentId && !candidate.restoredAt,
    );
    if (entryIndex >= 0) {
      manifest.archived[entryIndex] = { ...manifest.archived[entryIndex]!, restoredAt };
    }
    await writeJsonAtomic(manifestFile, manifest);
  });
  return { document: record };
}

/** The newest unrestored archive record that matches; used for feedback and re-ingest. */
export async function findArchivedRecord(
  root: string,
  match: (record: DocumentRecord) => boolean,
): Promise<DocumentRecord | undefined> {
  let best: ArchiveManifestEntry | undefined;
  for (const file of await manifestFiles(root)) {
    const manifest = await readJson<{ archived?: ArchiveManifestEntry[] }>(file).catch(
      () => undefined,
    );
    for (const entry of manifest?.archived ?? []) {
      if (!entry.restoredAt && entry.record && match(entry.record)) {
        if (!best || entry.archivedAt >= best.archivedAt) {
          best = entry;
        }
      }
    }
  }
  return best?.record;
}

/** Where the files of an archived (not restored) document lie now. */
export async function archivedDocumentDir(
  root: string,
  documentId: string,
): Promise<string | undefined> {
  let best: { dir: string; at: string } | undefined;
  for (const file of await manifestFiles(root)) {
    const manifest = await readJson<{ archived?: ArchiveManifestEntry[] }>(file).catch(
      () => undefined,
    );
    for (const entry of manifest?.archived ?? []) {
      if (entry.id !== documentId || entry.restoredAt) {
        continue;
      }
      if (!best || entry.archivedAt >= best.at) {
        const day = path.join(path.dirname(file), "documents");
        const names = (await fs.readdir(day).catch(() => [] as string[]))
          .filter((name) => name === documentId || name.startsWith(`${documentId}-`))
          .toSorted()
          .toReversed();
        if (names[0]) {
          best = { dir: path.join(day, names[0]), at: entry.archivedAt };
        }
      }
    }
  }
  return best?.dir;
}
