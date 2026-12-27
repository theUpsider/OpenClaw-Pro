import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import * as tar from "tar/raw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as backupScratch from "../infra/backup-scratch.js";
import { encodeTarEntry } from "./backup-tar.test-support.js";
import type { NormalizedArchiveEntry } from "./backup-verify-manifest.js";
import { BackupArchiveSpool, prepareDatabaseArtifacts } from "./backup-verify-spool.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.restoreAllMocks();
});

const ARCHIVE_ROOT = "2026-12-25T00-00-00.000Z-openclaw-backup";
const FIXTURE_PREFIX = `${ARCHIVE_ROOT}/payload/posix/tmp/fixture`;

function readEntryFor(contents: string): tar.ReadEntry {
  const bytes = Buffer.from(contents);
  const header = new tar.Header({
    path: "entry.sqlite",
    type: "File",
    size: bytes.length,
    mode: 0o600,
  });
  let offset = 0;
  return new tar.ReadEntry(header, undefined, undefined, false, {
    readBody() {
      if (offset >= bytes.length) {
        return null;
      }
      const chunk = bytes.subarray(offset);
      offset = bytes.length;
      return chunk;
    },
    async fill() {},
  });
}

async function readRegularFileContents(root: string, relative = ""): Promise<string[]> {
  const contents: string[] = [];
  const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
  for (const entry of entries) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      contents.push(...(await readRegularFileContents(root, child)));
    } else if (entry.isFile()) {
      contents.push(await fs.readFile(path.join(root, child), "utf8"));
    }
  }
  return contents.toSorted();
}

function installCaseFoldedScratchSymlink(): string[] {
  const scratchDirectories: string[] = [];
  const realCreate = backupScratch.createBackupScratchDirectory;
  vi.spyOn(backupScratch, "createBackupScratchDirectory").mockImplementation(async (root) => {
    const scratch = await realCreate(root);
    const parent = path.join(scratch.directory, "payload", ...FIXTURE_PREFIX.split("/"));
    await fs.mkdir(path.join(parent, "state"), { recursive: true, mode: 0o700 });
    await fs.symlink("state", path.join(parent, "State"));
    scratchDirectories.push(scratch.directory);
    return scratch;
  });
  return scratchDirectories;
}

function collidingEntries(): {
  entries: NormalizedArchiveEntry[];
  upper: NormalizedArchiveEntry;
  lower: NormalizedArchiveEntry;
} {
  const upper: NormalizedArchiveEntry = {
    raw: `${FIXTURE_PREFIX}/state/openclaw.sqlite`,
    normalized: `${FIXTURE_PREFIX}/state/openclaw.sqlite`,
    size: 5,
    type: "File",
  };
  const lower: NormalizedArchiveEntry = {
    raw: `${FIXTURE_PREFIX}/State/openclaw.sqlite`,
    normalized: `${FIXTURE_PREFIX}/State/openclaw.sqlite`,
    size: 6,
    type: "File",
  };
  return { entries: [upper, lower], upper, lower };
}

describe("BackupArchiveSpool case-folded temporary directories", () => {
  it("materializes captured colliding database twins to distinct paths", async () => {
    const tempRoot = tempDirs.make("backup-spool-capture-");
    vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    const scratchDirectories = installCaseFoldedScratchSymlink();
    const { entries, upper, lower } = collidingEntries();

    const spool = new BackupArchiveSpool();
    await spool.capture(readEntryFor("first"), upper.normalized);
    await spool.capture(readEntryFor("second"), lower.normalized);
    await expect(spool.materialize(entries)).resolves.toMatchObject({ missing: [] });

    const payloadRoot = path.join(scratchDirectories[0]!, "payload");
    expect(await readRegularFileContents(payloadRoot)).toEqual(["first", "second"]);

    await spool.discardExcept([upper]);
    expect(await readRegularFileContents(payloadRoot)).toEqual(["first"]);
  });

  it("extracts colliding database twins to distinct paths through the tar fallback", async () => {
    const tempRoot = tempDirs.make("backup-spool-tarx-");
    vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    const scratchDirectories = installCaseFoldedScratchSymlink();
    const { entries, upper, lower } = collidingEntries();
    const archivePath = path.join(tempRoot, "colliding.tar.gz");
    await fs.writeFile(
      archivePath,
      gzipSync(
        Buffer.concat([
          encodeTarEntry({ path: upper.raw, contents: "first" }),
          encodeTarEntry({ path: lower.raw, contents: "second" }),
          Buffer.alloc(1024),
        ]),
      ),
    );

    const spool = new BackupArchiveSpool();
    await prepareDatabaseArtifacts(archivePath, spool, entries);

    const payloadRoot = path.join(scratchDirectories[0]!, "payload");
    expect(await readRegularFileContents(payloadRoot)).toEqual(["first", "second"]);
  });
});
