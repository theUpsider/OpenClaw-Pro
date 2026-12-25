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
import { backupRestoreCommand, probeBackupRestoreCaseCollisionSupport } from "./backup-restore.js";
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

async function ownedGlobalSqliteBytes(state: OpenClawTestState, name: string): Promise<Uint8Array> {
  const fixture = state.path(`sqlite-fixtures/${name}`);
  await fs.mkdir(path.dirname(fixture), { recursive: true });
  createOwnedSqliteDatabase({ sqlitePath: fixture, role: "global" });
  return await fs.readFile(fixture);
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
        [agentUpperDir, agentLowerDir],
      ]) {
        expect(groups).toContainEqual(pair.map(archivePathFor).toSorted());
      }
      for (const pair of [
        [upperSame, lowerSame],
        [opaqueUpperDb, opaqueLowerDb],
        [agentUpperDb, agentLowerDb],
      ]) {
        expect(groups).not.toContainEqual(pair.map(archivePathFor).toSorted());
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
      const upperDir = `${STATE_ARCHIVE_ROOT}/Folder`;
      const lowerDir = `${STATE_ARCHIVE_ROOT}/folder`;
      const upperPath = `${upperDir}/a.txt`;
      const lowerPath = `${lowerDir}/a.txt`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: upperPath, contents: "upper\n" },
          { path: lowerPath, contents: "lower\n" },
        ],
        manifest: { caseCollisionGroups: [{ paths: [upperDir, lowerDir] }] },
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
      ).rejects.toThrow(/cannot keep colliding archive paths distinct.*Folder.*folder/iu);
      expect(probedTargetIsDirectory).toBe(true);
      expect(probedGroups).toEqual([[upperDir, lowerDir].toSorted()]);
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

describe("backup case collision edge cases", () => {
  it("accepts a declared twin of an owned global SQLite database", async () => {
    await withState(async (state) => {
      const sqliteBytes = await ownedGlobalSqliteBytes(state, "global.sqlite");
      const archivePath = state.path("sqlite-twin.tar.gz");
      const ownerPath = `${STATE_ARCHIVE_ROOT}/state/openclaw.sqlite`;
      const twinPath = `${STATE_ARCHIVE_ROOT}/state/OpenClaw.sqlite`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: ownerPath, contents: sqliteBytes },
          { path: twinPath, contents: "opaque twin\n" },
        ],
        manifest: {
          paths: { stateDir: STATE_DIR },
          sqliteSnapshots: [{ sourcePath: `${STATE_DIR}/state/openclaw.sqlite`, role: "global" }],
          caseCollisionGroups: [{ paths: [twinPath, ownerPath] }],
        },
      });
      await expect(verifyBackupArchive(archivePath)).resolves.toMatchObject({ ok: true });
    });
  });

  it("accepts a declared stray case variant of an owned global SQLite database", async () => {
    await withState(async (state) => {
      const sqliteBytes = await ownedGlobalSqliteBytes(state, "global-stray.sqlite");
      const archivePath = state.path("sqlite-stray.tar.gz");
      const ownerPath = `${STATE_ARCHIVE_ROOT}/state/openclaw.sqlite`;
      const strayPath = `${STATE_ARCHIVE_ROOT}/State/openclaw.sqlite`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: ownerPath, contents: sqliteBytes },
          { path: strayPath, contents: "opaque stray twin\n" },
        ],
        manifest: {
          paths: { stateDir: STATE_DIR },
          sqliteSnapshots: [{ sourcePath: `${STATE_DIR}/state/openclaw.sqlite`, role: "global" }],
          caseCollisionGroups: [
            { paths: [`${STATE_ARCHIVE_ROOT}/State`, `${STATE_ARCHIVE_ROOT}/state`] },
          ],
        },
      });
      await expect(verifyBackupArchive(archivePath)).resolves.toMatchObject({ ok: true });
    });
  });

  it("rejects a declared mis-cased SQLite path without the exact owner entry", async () => {
    await withState(async (state) => {
      const sqliteBytes = await ownedGlobalSqliteBytes(state, "global-missing.sqlite");
      const archivePath = state.path("sqlite-mis-cased.tar.gz");
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: `${STATE_ARCHIVE_ROOT}/State/openclaw.sqlite`, contents: sqliteBytes },
          { path: `${STATE_ARCHIVE_ROOT}/state/other.txt`, contents: "other\n" },
        ],
        manifest: {
          paths: { stateDir: STATE_DIR },
          sqliteSnapshots: [{ sourcePath: `${STATE_DIR}/state/openclaw.sqlite`, role: "global" }],
          caseCollisionGroups: [
            { paths: [`${STATE_ARCHIVE_ROOT}/State`, `${STATE_ARCHIVE_ROOT}/state`] },
          ],
        },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(
        /SQLite path with incorrect letter casing.*State\/openclaw\.sqlite/u,
      );
    });
  });

  it("rejects an owned SQLite sidecar beside a declared twin", async () => {
    await withState(async (state) => {
      const sqliteBytes = await ownedGlobalSqliteBytes(state, "global-sidecar.sqlite");
      const archivePath = state.path("sqlite-twin-owner-sidecar.tar.gz");
      const ownerPath = `${STATE_ARCHIVE_ROOT}/state/openclaw.sqlite`;
      const twinPath = `${STATE_ARCHIVE_ROOT}/state/OpenClaw.sqlite`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: ownerPath, contents: sqliteBytes },
          { path: twinPath, contents: "opaque twin\n" },
          { path: `${ownerPath}-wal`, contents: "wal\n" },
        ],
        manifest: {
          paths: { stateDir: STATE_DIR },
          sqliteSnapshots: [{ sourcePath: `${STATE_DIR}/state/openclaw.sqlite`, role: "global" }],
          caseCollisionGroups: [{ paths: [twinPath, ownerPath] }],
        },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(
        /SQLite snapshot sidecar.*state\/openclaw\.sqlite-wal/u,
      );
    });
  });

  it("rejects a case-mangled SQLite sidecar without an exact twin entry", async () => {
    await withState(async (state) => {
      const sqliteBytes = await ownedGlobalSqliteBytes(state, "global-mangled-sidecar.sqlite");
      const archivePath = state.path("sqlite-mangled-sidecar.tar.gz");
      const ownerPath = `${STATE_ARCHIVE_ROOT}/state/openclaw.sqlite`;
      const sidecarPath = `${STATE_ARCHIVE_ROOT}/State/openclaw.sqlite-wal`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: ownerPath, contents: sqliteBytes },
          { path: sidecarPath, contents: "wal\n" },
        ],
        manifest: {
          paths: { stateDir: STATE_DIR },
          sqliteSnapshots: [{ sourcePath: `${STATE_DIR}/state/openclaw.sqlite`, role: "global" }],
          caseCollisionGroups: [
            { paths: [`${STATE_ARCHIVE_ROOT}/state`, `${STATE_ARCHIVE_ROOT}/State`] },
          ],
        },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(
        /SQLite snapshot sidecar.*State\/openclaw\.sqlite-wal/u,
      );
    });
  });

  it("verifies a state-root twin without a directory header", async () => {
    await withState(async (state) => {
      const archivePath = state.path("state-root-twin.tar.gz");
      const stateRoot = buildBackupArchivePath(ARCHIVE_ROOT, "/h/.openclaw");
      const stateAliasRoot = buildBackupArchivePath(ARCHIVE_ROOT, "/h/.OpenClaw");
      const workspaceRoot = buildBackupArchivePath(ARCHIVE_ROOT, "/h/.OpenClaw/workspace");
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: `${stateRoot}/payload.txt`, contents: "state\n" },
          { path: `${workspaceRoot}/note.txt`, contents: "workspace\n" },
        ],
        manifest: {
          paths: { stateDir: "/h/.openclaw" },
          assets: [
            { kind: "state", sourcePath: "/h/.openclaw", archivePath: stateRoot },
            { kind: "workspace", sourcePath: "/h/.OpenClaw/workspace", archivePath: workspaceRoot },
          ],
          caseCollisionGroups: [{ paths: [stateAliasRoot, stateRoot] }],
        },
      });
      await expect(verifyBackupArchive(archivePath)).resolves.toMatchObject({ ok: true });
    });
  });

  it("records implicit ancestor collisions for a case-variant workspace and probes them on restore", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      await fs.writeFile(state.statePath("state.txt"), "state file\n");
      const workspaceRoot = path.join(state.root, "State");
      const workspaceDir = path.join(workspaceRoot, "workspace");
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.writeFile(path.join(workspaceDir, "workspace.txt"), "workspace file\n");
      await state.writeConfig({ agents: { entries: { main: { workspace: workspaceDir } } } });

      const created = await backupCreateCommand(createTestRuntime(), {
        output: state.path("workspace-twin.tar.gz"),
        verify: true,
        allowCaseCollisions: true,
      });
      const manifest = await readArchiveManifest(created.archivePath);
      const expectedGroup = [
        buildBackupArchivePath(created.archiveRoot, state.stateDir),
        buildBackupArchivePath(created.archiveRoot, workspaceRoot),
      ].toSorted();
      expect(manifestCollisionGroups(manifest)).toContainEqual(expectedGroup);

      const target = state.path("restored-workspace-twin");
      const probedGroups: string[][] = [];
      await backupRestoreCommand(createTestRuntime(), {
        archive: created.archivePath,
        target,
        probeCaseCollisions: async (targetPath, groups) => {
          probedGroups.push(...groups.map((group) => group.paths.toSorted()));
          return await probeBackupRestoreCaseCollisionSupport(targetPath, groups);
        },
      });
      expect(probedGroups).toContainEqual(expectedGroup);
      await expect(
        fs.readFile(
          path.join(
            target,
            buildBackupArchivePath(created.archiveRoot, state.statePath("state.txt")),
          ),
          "utf8",
        ),
      ).resolves.toBe("state file\n");
      await expect(
        fs.readFile(
          path.join(
            target,
            buildBackupArchivePath(created.archiveRoot, path.join(workspaceDir, "workspace.txt")),
          ),
          "utf8",
        ),
      ).resolves.toBe("workspace file\n");
    });
  });

  it("rejects archive entries beneath a symbolic-link twin even with a directory twin declared", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const archivePath = state.path("symlink-twin-escape.tar.gz");
      const linkPath = `${STATE_ARCHIVE_ROOT}/Linked`;
      const dirPath = `${STATE_ARCHIVE_ROOT}/linked`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: linkPath, type: "SymbolicLink", linkpath: "target" },
          { path: `${STATE_ARCHIVE_ROOT}/target`, type: "Directory" },
          { path: dirPath, type: "Directory" },
          { path: `${dirPath}/ok.txt`, contents: "ok\n" },
          { path: `${linkPath}/escape.txt`, contents: "escape\n" },
        ],
        manifest: { caseCollisionGroups: [{ paths: [dirPath, linkPath] }] },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(/beneath a symbolic link/iu);
    });
  });

  it("rejects entries beneath a folded symlink twin when no exact directory twin entry exists", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const archivePath = state.path("symlink-implicit-twin.tar.gz");
      const linkPath = `${STATE_ARCHIVE_ROOT}/Linked`;
      const foldedDirPath = `${STATE_ARCHIVE_ROOT}/linked`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: linkPath, type: "SymbolicLink", linkpath: "target" },
          { path: `${STATE_ARCHIVE_ROOT}/target`, type: "Directory" },
          { path: `${foldedDirPath}/ok.txt`, contents: "ok\n" },
        ],
        manifest: { caseCollisionGroups: [{ paths: [foldedDirPath, linkPath] }] },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(/beneath a symbolic link/iu);
    });
  });

  it("allows a declared directory twin beside a symlink without following the symlink on restore", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const archivePath = state.path("symlink-dir-twin.tar.gz");
      const linkPath = `${STATE_ARCHIVE_ROOT}/Linked`;
      const dirPath = `${STATE_ARCHIVE_ROOT}/linked`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: linkPath, type: "SymbolicLink", linkpath: "target" },
          { path: `${STATE_ARCHIVE_ROOT}/target`, type: "Directory" },
          { path: dirPath, type: "Directory" },
          { path: `${dirPath}/ok.txt`, contents: "ok\n" },
        ],
        manifest: { caseCollisionGroups: [{ paths: [dirPath, linkPath] }] },
      });
      await expect(verifyBackupArchive(archivePath)).resolves.toMatchObject({ ok: true });
      const target = state.path("restored-symlink-dir-twin");
      await backupRestoreCommand(createTestRuntime(), { archive: archivePath, target });
      expect((await fs.lstat(path.join(target, linkPath))).isSymbolicLink()).toBe(true);
      await expect(fs.readFile(path.join(target, dirPath, "ok.txt"), "utf8")).resolves.toBe("ok\n");
      await expect(fs.lstat(path.join(target, linkPath, "ok.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  it("records only the topmost collision for large colliding directory trees", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const upperDir = state.statePath("Project");
      const lowerDir = state.statePath("project");
      await fs.mkdir(upperDir, { recursive: true });
      await fs.mkdir(lowerDir, { recursive: true });
      const names = Array.from(
        { length: 3500 },
        (_, index) => `shared-collision-${String(index).padStart(4, "0")}-${"x".repeat(40)}.txt`,
      );
      for (const directory of [upperDir, lowerDir]) {
        for (let index = 0; index < names.length; index += 200) {
          await Promise.all(
            names
              .slice(index, index + 200)
              .map((name) => fs.writeFile(path.join(directory, name), "payload\n")),
          );
        }
      }
      const created = await backupCreateCommand(createTestRuntime(), {
        output: state.path("large-collision.tar.gz"),
        includeWorkspace: false,
        verify: true,
        allowCaseCollisions: true,
      });
      const manifest = await readArchiveManifest(created.archivePath);
      const expectedGroup = [
        buildBackupArchivePath(created.archiveRoot, upperDir),
        buildBackupArchivePath(created.archiveRoot, lowerDir),
      ].toSorted();
      expect(manifestCollisionGroups(manifest)).toEqual([expectedGroup]);
      await expect(verifyBackupArchive(created.archivePath)).resolves.toMatchObject({ ok: true });
    });
  });

  it("accepts descendants covered by a declared topmost collision without listing each descendant", async () => {
    await withState(async (state) => {
      const archivePath = state.path("topmost-descendants.tar.gz");
      const upperDir = `${STATE_ARCHIVE_ROOT}/Folder`;
      const lowerDir = `${STATE_ARCHIVE_ROOT}/folder`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: upperDir, type: "Directory" },
          { path: lowerDir, type: "Directory" },
          { path: `${upperDir}/same.txt`, contents: "upper same\n" },
          { path: `${lowerDir}/same.txt`, contents: "lower same\n" },
          { path: `${upperDir}/Only.txt`, contents: "upper only\n" },
          { path: `${lowerDir}/only.txt`, contents: "lower only\n" },
        ],
        manifest: { caseCollisionGroups: [{ paths: [upperDir, lowerDir] }] },
      });
      await expect(verifyBackupArchive(archivePath)).resolves.toMatchObject({ ok: true });
    });
  });

  it("derives implicit ancestor collisions identically at verify", async () => {
    await withState(async (state) => {
      const archivePath = state.path("implicit-ancestor.tar.gz");
      const upperDir = `${STATE_ARCHIVE_ROOT}/Project`;
      const lowerDir = `${STATE_ARCHIVE_ROOT}/project`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: `${upperDir}/a.txt`, contents: "upper\n" },
          { path: `${lowerDir}/a.txt`, contents: "lower\n" },
        ],
        manifest: { caseCollisionGroups: [{ paths: [upperDir, lowerDir] }] },
      });
      await expect(verifyBackupArchive(archivePath)).resolves.toMatchObject({ ok: true });
    });
  });

  it("rejects a non-topmost declared collision group alongside the topmost group", async () => {
    await withState(async (state) => {
      const archivePath = state.path("non-topmost-group.tar.gz");
      const upperDir = `${STATE_ARCHIVE_ROOT}/Folder`;
      const lowerDir = `${STATE_ARCHIVE_ROOT}/folder`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: upperDir, type: "Directory" },
          { path: lowerDir, type: "Directory" },
          { path: `${upperDir}/a.txt`, contents: "upper\n" },
          { path: `${lowerDir}/a.txt`, contents: "lower\n" },
        ],
        manifest: {
          caseCollisionGroups: [
            { paths: [upperDir, lowerDir] },
            { paths: [`${upperDir}/a.txt`, `${lowerDir}/a.txt`] },
          ],
        },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(/not topmost/iu);
    });
  });

  it("rejects a nested collision group omitted from the manifest", async () => {
    await withState(async (state) => {
      const archivePath = state.path("nested-omitted.tar.gz");
      const upperDir = `${STATE_ARCHIVE_ROOT}/Folder`;
      const lowerDir = `${STATE_ARCHIVE_ROOT}/folder`;
      const nfcPath = `${upperDir}/caf\u00e9.txt`;
      const nfdPath = `${upperDir}/cafe\u0301.txt`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: upperDir, type: "Directory" },
          { path: lowerDir, type: "Directory" },
          { path: nfcPath, contents: "nfc\n" },
          { path: nfdPath, contents: "nfd\n" },
        ],
        manifest: { caseCollisionGroups: [{ paths: [upperDir, lowerDir] }] },
      });
      await expect(verifyBackupArchive(archivePath)).rejects.toThrow(
        /portable path collision.*cafe/iu,
      );
    });
  });

  it("accepts every nested collision group whose variants share an exact parent", async () => {
    await withState(async (state) => {
      const archivePath = state.path("nested-declared.tar.gz");
      const upperDir = `${STATE_ARCHIVE_ROOT}/Folder`;
      const lowerDir = `${STATE_ARCHIVE_ROOT}/folder`;
      const nfcPath = `${upperDir}/caf\u00e9.txt`;
      const nfdPath = `${upperDir}/cafe\u0301.txt`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: upperDir, type: "Directory" },
          { path: lowerDir, type: "Directory" },
          { path: nfcPath, contents: "nfc\n" },
          { path: nfdPath, contents: "nfd\n" },
        ],
        manifest: {
          caseCollisionGroups: [{ paths: [upperDir, lowerDir] }, { paths: [nfcPath, nfdPath] }],
        },
      });
      await expect(verifyBackupArchive(archivePath)).resolves.toMatchObject({ ok: true });
    });
  });

  it("probes every recorded nested collision group before restore", async () => {
    await withState(async (state) => {
      const archivePath = state.path("nested-restore-probe.tar.gz");
      const upperDir = `${STATE_ARCHIVE_ROOT}/Folder`;
      const lowerDir = `${STATE_ARCHIVE_ROOT}/folder`;
      const nfcPath = `${upperDir}/caf\u00e9.txt`;
      const nfdPath = `${upperDir}/cafe\u0301.txt`;
      await writeArchiveFixture({
        archivePath,
        entries: [
          { path: upperDir, type: "Directory" },
          { path: lowerDir, type: "Directory" },
          { path: nfcPath, contents: "nfc\n" },
          { path: nfdPath, contents: "nfd\n" },
        ],
        manifest: {
          caseCollisionGroups: [{ paths: [upperDir, lowerDir] }, { paths: [nfcPath, nfdPath] }],
        },
      });
      const target = state.path("restore-nested-probe");
      const probedGroups: string[][] = [];
      await expect(
        backupRestoreCommand(createTestRuntime(), {
          archive: archivePath,
          target,
          probeCaseCollisions: async (_targetPath, groups) => {
            probedGroups.push(...groups.map((group) => group.paths.toSorted()));
            return groups.find((group) => group.paths.some((pathname) => pathname === nfdPath));
          },
        }),
      ).rejects.toThrow(/cannot keep colliding archive paths distinct.*cafe/iu);
      expect(probedGroups).toContainEqual([upperDir, lowerDir].toSorted());
      expect(probedGroups).toContainEqual([nfcPath, nfdPath].toSorted());
      await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("records nested parent collisions for an owned database beside a stray twin", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const agentsDir = state.statePath("agents");
      const agentsTwinDir = state.statePath("Agents");
      const ownedDir = path.join(agentsDir, "main");
      const strayDir = path.join(agentsDir, "Main");
      await fs.mkdir(ownedDir, { recursive: true });
      await fs.mkdir(strayDir, { recursive: true });
      await fs.mkdir(agentsTwinDir, { recursive: true });
      await state.writeConfig({ agents: { entries: { main: { agentDir: ownedDir } } } });
      createOwnedSqliteDatabase({
        sqlitePath: path.join(ownedDir, "openclaw-agent.sqlite"),
        role: "agent",
        agentId: "main",
      });
      await fs.writeFile(path.join(strayDir, "openclaw-agent.sqlite"), "stray copy\n");

      const created = await backupCreateCommand(createTestRuntime(), {
        output: state.path("agent-twin.tar.gz"),
        includeWorkspace: false,
        verify: true,
        allowCaseCollisions: true,
      });
      const manifest = await readArchiveManifest(created.archivePath);
      const archivePathFor = (sourcePath: string) =>
        buildBackupArchivePath(created.archiveRoot, sourcePath);
      const groups = manifestCollisionGroups(manifest);
      expect(groups).toContainEqual([agentsDir, agentsTwinDir].map(archivePathFor).toSorted());
      expect(groups).toContainEqual([ownedDir, strayDir].map(archivePathFor).toSorted());
      await expect(verifyBackupArchive(created.archivePath)).resolves.toMatchObject({ ok: true });
    });
  });

  it("fails creation when a symbolic link collides with an implicit directory asset path", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const workspaceDir = state.path("linked", "ws");
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.writeFile(path.join(workspaceDir, "note.txt"), "note\n");
      const configTarget = state.path("config-target.json");
      await fs.writeFile(
        configTarget,
        `${JSON.stringify({ agents: { entries: { main: { workspace: workspaceDir } } } })}\n`,
      );
      const configLink = state.path("Linked");
      await fs.symlink("config-target.json", configLink);
      state.envVars.OPENCLAW_CONFIG_PATH = configLink;
      state.applyEnv();

      await expect(
        backupCreateCommand(createTestRuntime(), {
          output: state.path("symlink-collision.tar.gz"),
          includeWorkspace: true,
          allowCaseCollisions: true,
        }),
      ).rejects.toThrow(/symbolic link.*Linked.*linked\/ws/iu);
      await expect(fs.stat(state.path("symlink-collision.tar.gz"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  it("reports the collision-group count when the manifest exceeds its size limit", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withState(async (state) => {
      const deepDir = path.join(
        state.stateDir,
        "a".repeat(200),
        "b".repeat(200),
        "c".repeat(200),
        "d".repeat(200),
      );
      await fs.mkdir(deepDir, { recursive: true });
      const suffix = "x".repeat(220);
      const pairs = 600;
      for (let start = 0; start < pairs; start += 50) {
        await Promise.all(
          Array.from({ length: Math.min(50, pairs - start) }, (_, offset) => {
            const index = start + offset;
            const stem = `case-${String(index).padStart(4, "0")}-${suffix}.txt`;
            return Promise.all([
              fs.writeFile(path.join(deepDir, `C${stem.slice(1)}`), "upper\n"),
              fs.writeFile(path.join(deepDir, stem), "lower\n"),
            ]);
          }).flat(),
        );
      }

      await expect(
        backupCreateCommand(createTestRuntime(), {
          output: state.path("oversized-groups.tar.gz"),
          includeWorkspace: false,
          allowCaseCollisions: true,
        }),
      ).rejects.toThrow(new RegExp(`${pairs} case collision groups.*1048576`, "iu"));
    });
  }, 60_000);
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
