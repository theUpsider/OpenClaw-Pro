import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { DocumentRecord } from "./store.js";

type IndexFile = { version?: number; documents?: DocumentRecord[] };

const indexQueues = new Map<string, Promise<void>>();

/**
 * Serializes file updates in this process, keyed by the resolved path. Archive writers across
 * processes additionally hold the hygiene flock on `<root>/.hygiene.lock`.
 */
export async function withFileQueue<T>(file: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const previous = indexQueues.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => gate);
  indexQueues.set(key, queued);
  await previous.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    if (indexQueues.get(key) === queued) {
      indexQueues.delete(key);
    }
  }
}

/** Only an absent file means an empty index; any other read error stops before writing. */
async function readIndex(file: string): Promise<IndexFile | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  return JSON.parse(raw) as IndexFile;
}

async function writeIndexAtomic(file: string, value: IndexFile): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${randomUUID()}`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await fs.rename(temporary, file);
}

/**
 * Read-modify-write of index.json under the per-file queue. `update` receives the
 * current documents after any earlier writer finished, so parallel inserts and
 * removals merge instead of overwriting each other.
 */
export async function updateIndex(
  root: string,
  update: (documents: DocumentRecord[]) => DocumentRecord[],
): Promise<DocumentRecord[]> {
  const indexFile = path.join(root, "index.json");
  return withFileQueue(indexFile, async () => {
    const index = (await readIndex(indexFile)) ?? { version: 1, documents: [] };
    const documents = index.documents ?? [];
    const next = update(documents);
    if (next === documents) {
      return documents;
    }
    await writeIndexAtomic(indexFile, { version: index.version ?? 1, documents: next });
    return next;
  });
}
