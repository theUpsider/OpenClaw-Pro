import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { archiveDocuments, listArchived } from "./archive.js";
import { updateIndex } from "./index-file.js";
import { DocReviewStore } from "./store.js";

const encoder = new TextEncoder();
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

async function makeStore(prefix: string): Promise<{ root: string; store: DocReviewStore }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  directories.push(root);
  const store = new DocReviewStore(root);
  await store.init();
  return { root, store };
}

async function readIndexIds(root: string): Promise<string[]> {
  const raw = await fs.readFile(path.join(root, "index.json"), "utf8");
  const index = JSON.parse(raw) as { documents?: { id: string }[] };
  return (index.documents ?? []).map((document) => document.id);
}

async function ingestFive(store: DocReviewStore, at: string): Promise<string[]> {
  const created = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      store.createDocument({
        name: `doc-${index}.md`,
        format: "markdown",
        bytes: encoder.encode(`# Dokument ${index}\n`),
        source: {
          kind: "chat",
          reference: `chat:doc-${index}.md`,
          sha256: `sha-${index}`,
          at,
        },
        at,
      }),
    ),
  );
  return created.map(({ document }) => document.id).toSorted();
}

describe("index.json read-modify-write under concurrency", () => {
  it("keeps all five documents when five ingests run in parallel", async () => {
    const { root, store } = await makeStore("docreview-index-race-");
    const at = "2026-12-24T09:00:00.000Z";
    const expected = await ingestFive(store, at);
    expect(expected).toHaveLength(5);
    expect(await readIndexIds(root)).toEqual(expected);
  });

  it("keeps all entries across repeated parallel ingest rounds", async () => {
    const { root, store } = await makeStore("docreview-index-race-rounds-");
    const expected: string[] = [];
    for (let round = 0; round < 3; round += 1) {
      const at = `2026-12-24T09:0${round}:00.000Z`;
      expected.push(
        ...(
          await Promise.all(
            Array.from({ length: 5 }, (_, index) =>
              store.createDocument({
                name: `round-${round}-doc-${index}.md`,
                format: "markdown",
                bytes: encoder.encode(`# Runde ${round} Dokument ${index}\n`),
                source: {
                  kind: "chat",
                  reference: `chat:round-${round}-doc-${index}.md`,
                  sha256: `round-${round}-sha-${index}`,
                  at,
                },
                at,
              }),
            ),
          )
        ).map(({ document }) => document.id),
      );
    }
    expect((await readIndexIds(root)).toSorted()).toEqual(expected.toSorted());
  });

  it("removes all archived ids when five archives run in parallel", async () => {
    const { root, store } = await makeStore("docreview-archive-race-");
    const at = "2026-12-24T09:00:00.000Z";
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const { document } = await store.createDocument({
        name: `doc-${index}.md`,
        format: "markdown",
        bytes: encoder.encode(`# Dokument ${index}\n`),
        source: {
          kind: "chat",
          reference: `chat:doc-${index}.md`,
          sha256: `sha-${index}`,
          at,
        },
        at,
      });
      ids.push(document.id);
    }
    expect(await readIndexIds(root)).toEqual(ids.toSorted());
    await Promise.all(
      ids.map((id) => archiveDocuments(root, [{ id, reason: "test" }], new Date(at))),
    );
    expect(await readIndexIds(root)).toEqual([]);
    expect((await listArchived(root)).map((entry) => entry.id).toSorted()).toEqual(ids.toSorted());
  });

  it("does not overwrite the index when it cannot be read", async () => {
    const { root } = await makeStore("docreview-index-read-error-");
    const indexFile = path.join(root, "index.json");
    await fs.symlink("index.json", indexFile);
    await expect(updateIndex(root, () => [])).rejects.toThrow();
    expect((await fs.lstat(indexFile)).isSymbolicLink()).toBe(true);
  });
});
