import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import * as tar from "tar/raw";
import { describe, expect, it } from "vitest";
import { buildBackupArchivePath } from "../infra/backup-archive-path-policy.js";
import { createOwnedSqliteDatabase } from "../infra/backup-create-family.test-support.js";
import { withIsolatedBackupState } from "../infra/backup-create.test-support.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { backupRestoreCommand } from "./backup-restore.js";
import { encodeTarEntry } from "./backup-tar.test-support.js";
import type { BackupManifest } from "./backup-verify-manifest.js";
import { verifyBackupArchive } from "./backup-verify.js";
import { backupCreateCommand } from "./backup.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const ARCHIVE_ROOT = "2026-08-12T00-00-00.000Z-openclaw-backup";
const STATE_DIR = "/tmp/.openclaw";
const STATE_ARCHIVE_ROOT = buildBackupArchivePath(ARCHIVE_ROOT, STATE_DIR);

const withState = (run: (state: OpenClawTestState) => Promise<void>) =>
  withIsolatedBackupState(
    { layout: "state-only", scenario: "minimal", prefix: "oc-case-collision-" },
    run,
  );

function sha256File(filePath: string): Promise<string> {
  return fs.readFile(filePath).then((bytes) => createHash("sha256").update(bytes).digest("hex"));
}

async function listRelativeFiles(root: string, relative = ""): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const child = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listRelativeFiles(root, child)));
    } else if (entry.isFile()) {
      files.push(child);
    }
  }
  return files.toSorted();
}

async function readArchiveManifest(archivePath: string): Promise<BackupManifest> {
  let content: string | undefined;
  await tar.list({
    file: archivePath,
    async onEntry(entry) {
      if (entry.path.endsWith("/manifest.json")) {
        content = Buffer.from(await entry.bytes()).toString("utf8");
      }
    },
  });
  if (content === undefined) {
    throw new Error("Archive manifest is missing.");
  }
  return JSON.parse(content) as BackupManifest;
}

function sqliteMarker(sqlitePath: string, value: string): void {
  const sqlite = requireNodeSqlite();
  const database = new sqlite.DatabaseSync(sqlitePath);
  try {
    database.exec("CREATE TABLE twin_markers (value TEXT NOT NULL)");
    database.prepare("INSERT INTO twin_markers (value) VALUES (?)").run(value);
  } finally {
    database.close();
  }
}

function readSqliteMarker(sqlitePath: string): string {
  const sqlite = requireNodeSqlite();
  const database = new sqlite.DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const row = database.prepare("SELECT value FROM twin_markers").get() as
      | { value: string }
      | undefined;
    return row?.value ?? "";
  } finally {
    database.close();
  }
}

async function writeArchiveFixture(params: {
  archivePath: string;
  entries: Array<{
    path: string;
    contents?: string | Uint8Array;
    type?: "File" | "Directory" | "Link" | "SymbolicLink";
    linkpath?: string;
  }>;
  manifest?: Record<string, unknown>;
}): Promise<void> {
  const manifest = {
    schemaVersion: 1,
    createdAt: "2026-08-12T00:00:00.000Z",
    archiveRoot: ARCHIVE_ROOT,
    runtimeVersion: "test",
    platform: process.platform,
    nodeVersion: process.version,
    assets: [{ kind: "state", sourcePath: STATE_DIR, archivePath: STATE_ARCHIVE_ROOT }],
    ...params.manifest,
  };
  await fs.writeFile(
    params.archivePath,
    gzipSync(
      Buffer.concat([
        encodeTarEntry({
          path: `${ARCHIVE_ROOT}/manifest.json`,
          contents: `${JSON.stringify(manifest)}\n`,
        }),
        ...params.entries.map((entry) => encodeTarEntry(entry)),
        Buffer.alloc(1024),
      ]),
    ),
  );
}

function manifestCollisionGroups(manifest: BackupManifest): string[][] {
  return (manifest.caseCollisionGroups ?? []).map((group) => group.paths.toSorted());
}

describe("backup case collisions", () => {
  it("creates, verifies, and restores a case-colliding file pair when allowed", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const upperPath = state.statePath("Colliding.txt");
      const lowerPath = state.statePath("colliding.txt");
      await fs.writeFile(upperPath, "upper file\n");
      await fs.writeFile(lowerPath, "lower file\n");

      const created = await backupCreateCommand(createTestRuntime(), {
        output: state.path("backup.tar.gz"),
        includeWorkspace: false,
        verify: true,
        allowCaseCollisions: true,
      });
      const manifest = await readArchiveManifest(created.archivePath);
      const expectedGroup = [
        buildBackupArchivePath(created.archiveRoot, upperPath),
        buildBackupArchivePath(created.archiveRoot, lowerPath),
      ].toSorted();
      expect(manifestCollisionGroups(manifest)).toContainEqual(expectedGroup);
      await expect(verifyBackupArchive(created.archivePath)).resolves.toMatchObject({ ok: true });

      const target = state.path("restored");
      await backupRestoreCommand(createTestRuntime(), { archive: created.archivePath, target });
      const restoredUpper = path.join(
        target,
        buildBackupArchivePath(created.archiveRoot, upperPath),
      );
      const restoredLower = path.join(
        target,
        buildBackupArchivePath(created.archiveRoot, lowerPath),
      );
      await expect(fs.readFile(restoredUpper, "utf8")).resolves.toBe("upper file\n");
      await expect(fs.readFile(restoredLower, "utf8")).resolves.toBe("lower file\n");
      expect(await sha256File(restoredUpper)).toBe(await sha256File(upperPath));
      expect(await sha256File(restoredLower)).toBe(await sha256File(lowerPath));
    });
  });

  it("round-trips colliding directories, twin SQLite files, and agent snapshots without mixing twins", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const collisionRoot = state.statePath("collisions");
      const upperDir = path.join(collisionRoot, "Folder");
      const lowerDir = path.join(collisionRoot, "folder");
      await fs.mkdir(upperDir, { recursive: true });
      await fs.mkdir(lowerDir, { recursive: true });
      const upperSame = path.join(upperDir, "same.txt");
      const lowerSame = path.join(lowerDir, "same.txt");
      const upperOnly = path.join(upperDir, "upper-only.txt");
      const lowerOnly = path.join(lowerDir, "lower-only.txt");
      const opaqueUpperDb = path.join(upperDir, "twin.sqlite");
      const opaqueLowerDb = path.join(lowerDir, "twin.sqlite");
      await fs.writeFile(upperSame, "upper same\n");
      await fs.writeFile(lowerSame, "lower same\n");
      await fs.writeFile(upperOnly, "upper only\n");
      await fs.writeFile(lowerOnly, "lower only\n");
      createOwnedSqliteDatabase({ sqlitePath: opaqueUpperDb, role: "agent", agentId: "alpha" });
      sqliteMarker(opaqueUpperDb, "upper-opaque");
      createOwnedSqliteDatabase({ sqlitePath: opaqueLowerDb, role: "agent", agentId: "beta" });
      sqliteMarker(opaqueLowerDb, "lower-opaque");

      const agentUpperDir = path.join(collisionRoot, "AgentRoot");
      const agentLowerDir = path.join(collisionRoot, "agentroot");
      await fs.mkdir(agentUpperDir, { recursive: true });
      await fs.mkdir(agentLowerDir, { recursive: true });
      await state.writeConfig({
        agents: {
          entries: {
            alpha: { agentDir: agentUpperDir },
            beta: { agentDir: agentLowerDir },
          },
        },
      });
      const agentUpperDb = path.join(agentUpperDir, "openclaw-agent.sqlite");
      const agentLowerDb = path.join(agentLowerDir, "openclaw-agent.sqlite");
      createOwnedSqliteDatabase({ sqlitePath: agentUpperDb, role: "agent", agentId: "alpha" });
      sqliteMarker(agentUpperDb, "upper-agent");
      createOwnedSqliteDatabase({ sqlitePath: agentLowerDb, role: "agent", agentId: "beta" });
      sqliteMarker(agentLowerDb, "lower-agent");

      const created = await backupCreateCommand(createTestRuntime(), {
        output: state.path("backup.tar.gz"),
        includeWorkspace: false,
        verify: true,
        allowCaseCollisions: true,
      });
      const manifest = await readArchiveManifest(created.archivePath);
      const groups = manifestCollisionGroups(manifest);
      const archivePathFor = (sourcePath: string) =>
        buildBackupArchivePath(created.archiveRoot, sourcePath);
      for (const pair of [
        [upperDir, lowerDir],
        [upperSame, lowerSame],
        [opaqueUpperDb, opaqueLowerDb],
        [agentUpperDir, agentLowerDir],
        [agentUpperDb, agentLowerDb],
      ]) {
        expect(groups).toContainEqual(pair.map(archivePathFor).toSorted());
      }
      await expect(verifyBackupArchive(created.archivePath)).resolves.toMatchObject({ ok: true });

      const target = state.path("restored");
      await backupRestoreCommand(createTestRuntime(), { archive: created.archivePath, target });
      const extracted = state.path("extracted");
      await fs.mkdir(extracted, { recursive: true });
      await tar.x({
        file: created.archivePath,
        cwd: extracted,
        strict: true,
        preserveOwner: false,
      });
      const restoredFiles = await listRelativeFiles(target);
      const extractedFiles = await listRelativeFiles(extracted);
      expect(restoredFiles).toEqual(extractedFiles);
      for (const relative of restoredFiles) {
        expect(await sha256File(path.join(target, relative))).toBe(
          await sha256File(path.join(extracted, relative)),
        );
      }
      for (const sourceFile of [
        upperSame,
        lowerSame,
        upperOnly,
        lowerOnly,
        opaqueUpperDb,
        opaqueLowerDb,
      ]) {
        const restoredFile = path.join(target, archivePathFor(sourceFile));
        expect(await sha256File(restoredFile)).toBe(await sha256File(sourceFile));
      }
      expect(readSqliteMarker(path.join(target, archivePathFor(agentUpperDb)))).toBe("upper-agent");
      expect(readSqliteMarker(path.join(target, archivePathFor(agentLowerDb)))).toBe("lower-agent");
    });
  });

  it("creates, verifies, and restores an NFC/NFD colliding pair when allowed", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const nfcPath = state.statePath("caf\u00e9.txt");
      const nfdPath = state.statePath("cafe\u0301.txt");
      expect(nfcPath).not.toBe(nfdPath);
      await fs.writeFile(nfcPath, "nfc content\n");
      await fs.writeFile(nfdPath, "nfd content\n");

      const created = await backupCreateCommand(createTestRuntime(), {
        output: state.path("backup.tar.gz"),
        includeWorkspace: false,
        verify: true,
        allowCaseCollisions: true,
      });
      const manifest = await readArchiveManifest(created.archivePath);
      const expectedGroup = [
        buildBackupArchivePath(created.archiveRoot, nfcPath),
        buildBackupArchivePath(created.archiveRoot, nfdPath),
      ].toSorted();
      expect(manifestCollisionGroups(manifest)).toContainEqual(expectedGroup);
      await expect(verifyBackupArchive(created.archivePath)).resolves.toMatchObject({ ok: true });

      const target = state.path("restored");
      await backupRestoreCommand(createTestRuntime(), { archive: created.archivePath, target });
      const restoredNfc = path.join(target, buildBackupArchivePath(created.archiveRoot, nfcPath));
      const restoredNfd = path.join(target, buildBackupArchivePath(created.archiveRoot, nfdPath));
      await expect(fs.readFile(restoredNfc, "utf8")).resolves.toBe("nfc content\n");
      await expect(fs.readFile(restoredNfd, "utf8")).resolves.toBe("nfd content\n");
      expect(await sha256File(restoredNfc)).toBe(await sha256File(nfcPath));
      expect(await sha256File(restoredNfd)).toBe(await sha256File(nfdPath));
    });
  });

  it("guard: keeps rejecting colliding paths without --allow-case-collisions", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      await fs.writeFile(state.statePath("Colliding.txt"), "upper file\n");
      await fs.writeFile(state.statePath("colliding.txt"), "lower file\n");
      await expect(
        backupCreateCommand(createTestRuntime(), {
          output: state.path("backup.tar.gz"),
          includeWorkspace: false,
          verify: true,
        }),
      ).rejects.toThrow(/portable path collision/i);
    });
  });

  it("restore aborts before extraction when the target filesystem cannot keep colliding paths distinct", async () => {
    await withState(async (state) => {
      const archivePath = state.path("colliding.tar.gz");
      const upperPath = `${STATE_ARCHIVE_ROOT}/Folder/a.txt`;
      const lowerPath = `${STATE_ARCHIVE_ROOT}/folder/a.txt`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: upperPath, contents: "upper\n" },
          { path: lowerPath, contents: "lower\n" },
        ],
        manifest: { caseCollisionGroups: [{ paths: [upperPath, lowerPath] }] },
      });

      const target = state.path("unsuitable-restore");
      let probedTargetIsDirectory = false;
      const probedGroups: string[][] = [];
      await expect(
        backupRestoreCommand(createTestRuntime(), {
          archive: archivePath,
          target,
          probeCaseCollisions: async (targetPath, groups) => {
            probedTargetIsDirectory = (await fs.stat(targetPath)).isDirectory();
            probedGroups.push(...groups.map((group) => group.paths.toSorted()));
            return groups[0];
          },
        }),
      ).rejects.toThrow(
        /cannot keep colliding archive paths distinct.*Folder\/a\.txt.*folder\/a\.txt/iu,
      );
      expect(probedTargetIsDirectory).toBe(true);
      expect(probedGroups).toEqual([[upperPath, lowerPath].toSorted()]);
      await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });

      const existingTarget = state.path("unsuitable-existing-restore");
      await fs.mkdir(existingTarget);
      await expect(
        backupRestoreCommand(createTestRuntime(), {
          archive: archivePath,
          target: existingTarget,
          probeCaseCollisions: async (_targetPath, groups) => groups[0],
        }),
      ).rejects.toThrow(/cannot keep colliding archive paths distinct/i);
      expect(await fs.readdir(existingTarget)).toEqual([]);
    });
  });
});

describe("backup manifest collision groups", () => {
  it("guard: rejects an unrecorded portable path collision", async () => {
    await withState(async (state) => {
      const archivePath = state.path("unrecorded.tar.gz");
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: `${STATE_ARCHIVE_ROOT}/Folder/a.txt`, contents: "upper\n" },
          { path: `${STATE_ARCHIVE_ROOT}/folder/a.txt`, contents: "lower\n" },
        ],
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(/portable path collision/i);
    });
  });

  it("rejects a collision when only another collision is recorded", async () => {
    await withState(async (state) => {
      const archivePath = state.path("partial.tar.gz");
      const recordedUpper = `${STATE_ARCHIVE_ROOT}/Recorded.txt`;
      const recordedLower = `${STATE_ARCHIVE_ROOT}/recorded.txt`;
      const unrecordedUpper = `${STATE_ARCHIVE_ROOT}/Unrecorded.txt`;
      const unrecordedLower = `${STATE_ARCHIVE_ROOT}/unrecorded.txt`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: recordedUpper, contents: "recorded upper\n" },
          { path: recordedLower, contents: "recorded lower\n" },
          { path: unrecordedUpper, contents: "unrecorded upper\n" },
          { path: unrecordedLower, contents: "unrecorded lower\n" },
        ],
        manifest: {
          caseCollisionGroups: [{ paths: [recordedUpper, recordedLower] }],
        },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(
        /portable path collision.*Unrecorded\.txt.*unrecorded\.txt/iu,
      );
    });
  });

  it("guard: still rejects exactly duplicate archive entry paths with collision groups declared", async () => {
    await withState(async (state) => {
      const archivePath = state.path("duplicate.tar.gz");
      const duplicatePath = `${STATE_ARCHIVE_ROOT}/duplicate.txt`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: duplicatePath, contents: "first\n" },
          { path: duplicatePath, contents: "second\n" },
        ],
        manifest: {
          caseCollisionGroups: [{ paths: [duplicatePath, `${STATE_ARCHIVE_ROOT}/DUPLICATE.txt`] }],
        },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(/duplicate entry path/i);
    });
  });

  it("rejects a manifest collision group that does not match the archive entries", async () => {
    await withState(async (state) => {
      const archivePath = state.path("bogus-group.tar.gz");
      await writeArchiveFixture({
        archivePath,
        entries: [{ path: `${STATE_ARCHIVE_ROOT}/note.txt`, contents: "note\n" }],
        manifest: {
          caseCollisionGroups: [
            {
              paths: [`${STATE_ARCHIVE_ROOT}/missing.txt`, `${STATE_ARCHIVE_ROOT}/MISSING.txt`],
            },
          ],
        },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(
        /case collision group does not match archive entries/i,
      );
    });
  });

  it("rejects a manifest collision group whose paths do not collide", async () => {
    await withState(async (state) => {
      const archivePath = state.path("non-colliding-group.tar.gz");
      await writeArchiveFixture({
        archivePath,
        entries: [{ path: `${STATE_ARCHIVE_ROOT}/note.txt`, contents: "note\n" }],
        manifest: {
          caseCollisionGroups: [
            {
              paths: [`${STATE_ARCHIVE_ROOT}/one.txt`, `${STATE_ARCHIVE_ROOT}/two.txt`],
            },
          ],
        },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(/do not collide/i);
    });
  });
});
