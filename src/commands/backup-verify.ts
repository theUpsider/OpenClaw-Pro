import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  arePortableArchivePathsDeclaredCollisions,
  arePortableArchivePathsExplainedCollisions,
  buildBackupArchivePath,
  buildPortableArchivePathCollisionLookup,
  findPortableArchiveEntryPathCollision,
  isArchivePathWithin,
  normalizeArchivePath,
  normalizeArchiveRoot,
  recordArchiveSymbolicLink,
  resolvePortableArchivePathKey,
  type BackupSymbolicLink,
} from "../infra/backup-archive-path-policy.js";
import { createBackupProgressLogger, type ReportBackupProgress } from "../infra/backup-progress.js";
import { readEngineAnchor } from "../infra/database-engine/open.js";
import { readEngineAnchorIdentity } from "../infra/database-engine/physical-store-inspection.js";
import { loadSqliteVecExtension } from "../infra/database-engine/sqlite-vec.js";
import { sha256File } from "../infra/directory-durability.js";
import { formatErrorMessage, hasErrnoCode } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import { configureSqliteReadOnlyPragmas } from "../infra/sqlite-wal.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { assertOpenClawAgentDatabaseOwner } from "../state/openclaw-agent-db-maintenance.js";
import { readOpenClawAgentDatabaseRegistryRows } from "../state/openclaw-agent-db-registry.read.js";
import { resolveBackupRecoveryConfig } from "./backup-recovery-config.js";
import type { BackupSqliteSnapshotFact } from "./backup-resource-inventory.js";
import { resolveBackupArchivePath } from "./backup-shared.js";
import {
  type BackupManifest,
  type NormalizedArchiveEntry,
  buildBackupArchiveEntryPathLookup,
  findBackupArchiveSqliteSidecar,
  isRegularArchiveFile,
  isRootBackupManifestEntry,
  parseBackupManifest,
  resolvePostgresRestoreEntries,
  verifyBackupCaseCollisionGroups,
  verifyBackupManifestEntries,
  verifyBackupSqliteCoverage,
} from "./backup-verify-manifest.js";
import {
  assertSqliteSnapshotFileShape,
  prepareDatabaseArtifacts,
  BackupArchiveSpool,
  listBackupArchiveEntries,
  resolveExtractionBytes,
  assertSnapshotExtractionBudget,
} from "./backup-verify-spool.js";

type BackupVerifyResult = Awaited<ReturnType<typeof verifyBackupArchive>>;

type SqliteSnapshotIdentity = { role: "global" } | { role: "agent"; agentId: string };

type SqliteSnapshotEntry = NormalizedArchiveEntry & SqliteSnapshotOwner;

function formatResult(result: BackupVerifyResult): string {
  return [
    terminalText`Backup archive OK: ${result.archivePath}`,
    terminalText`Archive root: ${result.archiveRoot}`,
    terminalText`Created at: ${result.createdAt}`,
    terminalText`Runtime version: ${result.runtimeVersion}`,
    terminalText`Assets verified: ${result.assetCount}`,
    terminalText`Archive entries scanned: ${result.entryCount}`,
    terminalText`Symbolic links checked: ${result.symlinkCount}`,
    result.sqliteInventoryVerified
      ? "SQLite database inventory verified."
      : "SQLite database coverage unknown: this legacy archive has no database inventory.",
    ...(result.warnings ?? []).map((warning) => terminalText`${warning}`),
  ].join("\n");
}

function assertCanonicalStateAssetRoot(manifest: BackupManifest): void {
  const stateAssets = manifest.assets.filter((asset) => asset.kind === "state");
  const stateAsset = stateAssets[0];
  if (!stateAsset) {
    return;
  }
  if (stateAssets.length !== 1) {
    throw new Error(
      `Backup manifest must contain at most one state asset; found ${stateAssets.length}.`,
    );
  }
  const stateAssetRoot = normalizeArchivePath(
    stateAsset.archivePath,
    "Backup manifest state asset path",
  );
  const expectedStateAssetRoot = buildBackupArchivePath(
    normalizeArchiveRoot(manifest.archiveRoot),
    stateAsset.sourcePath,
  );
  if (stateAssetRoot !== expectedStateAssetRoot) {
    throw new Error("Backup manifest state asset archivePath does not match its sourcePath.");
  }
}

type SqliteSnapshotOwner = { archivePath: string } & SqliteSnapshotIdentity;

function listSqliteSnapshotEntries(
  entries: NormalizedArchiveEntry[],
  owners: SqliteSnapshotOwner[],
  postgresAnchors: ReadonlySet<string>,
  companionAnchors: ReadonlySet<string>,
  collisionLookup: ReadonlyMap<string, number>,
): SqliteSnapshotEntry[] {
  const entryLookup = buildBackupArchiveEntryPathLookup(entries);
  const ownersByExactPath = new Map(owners.map((owner) => [owner.archivePath, owner]));
  const ownersByPortablePath = new Map<string, SqliteSnapshotOwner[]>();
  for (const owner of owners) {
    const key = resolvePortableArchivePathKey(owner.archivePath);
    const group = ownersByPortablePath.get(key);
    if (group) {
      group.push(owner);
    } else {
      ownersByPortablePath.set(key, [owner]);
    }
  }
  for (const owner of owners) {
    const sidecar = findBackupArchiveSqliteSidecar(entryLookup, owner.archivePath);
    if (sidecar) {
      throw new Error(`Backup contains a SQLite snapshot sidecar: ${sidecar.entryPath}`);
    }
  }
  const snapshots: SqliteSnapshotEntry[] = [];
  for (const entry of entries) {
    const owner = ownersByExactPath.get(entry.normalized);
    if (!owner) {
      const foldedOwners = ownersByPortablePath.get(
        resolvePortableArchivePathKey(entry.normalized),
      );
      if (
        foldedOwners &&
        !foldedOwners.some(
          (candidate) =>
            entryLookup.byExactPath.has(candidate.archivePath) &&
            arePortableArchivePathsExplainedCollisions(
              collisionLookup,
              candidate.archivePath,
              entry.normalized,
            ),
        )
      ) {
        throw new Error(
          `Backup contains a SQLite path with incorrect letter casing: ${entry.normalized}`,
        );
      }
      continue;
    }
    if (!isRegularArchiveFile(entry.type)) {
      throw new Error(`SQLite snapshot must be a regular archive file: ${entry.normalized}`);
    }
    if (companionAnchors.has(entry.normalized)) {
      continue;
    }
    const exportPath = `${entry.normalized}.postgres`;
    const image = postgresAnchors.has(entry.normalized)
      ? entryLookup.byExactPath.get(`${exportPath}/database.sqlite`)
      : entry;
    if (!image || !isRegularArchiveFile(image.type)) {
      throw new Error(`PostgreSQL snapshot is missing its portable database: ${exportPath}`);
    }
    snapshots.push({ ...image, ...owner });
  }
  return snapshots;
}

function verifyStateAssetRootAliases(
  entries: NormalizedArchiveEntry[],
  manifest: BackupManifest,
): void {
  const stateDir =
    manifest.paths?.stateDir ?? manifest.assets.find((asset) => asset.kind === "state")?.sourcePath;
  if (!stateDir) {
    return;
  }
  const stateAssetRoot = buildBackupArchivePath(manifest.archiveRoot, stateDir);
  const portableStateRoot = resolvePortableArchivePathKey(stateAssetRoot);
  const collisionLookup = buildPortableArchivePathCollisionLookup(manifest.caseCollisionGroups);
  for (const entry of entries) {
    if (
      isArchivePathWithin(resolvePortableArchivePathKey(entry.normalized), portableStateRoot) &&
      !isArchivePathWithin(entry.normalized, stateAssetRoot) &&
      !isDeclaredCollisionStateAlias({
        entryPath: entry.normalized,
        stateAssetRoot,
        collisionLookup,
      })
    ) {
      throw new Error(`Backup contains a case-mangled state asset path: ${entry.normalized}`);
    }
  }
}

function isDeclaredCollisionStateAlias(params: {
  entryPath: string;
  stateAssetRoot: string;
  collisionLookup: ReadonlyMap<string, number>;
}): boolean {
  const entryParts = params.entryPath.split("/");
  const stateParts = params.stateAssetRoot.split("/");
  if (entryParts.length < stateParts.length) {
    return false;
  }
  for (let index = 1; index <= stateParts.length; index += 1) {
    const entryPrefix = entryParts.slice(0, index).join("/");
    const statePrefix = stateParts.slice(0, index).join("/");
    if (
      entryPrefix !== statePrefix &&
      arePortableArchivePathsDeclaredCollisions(params.collisionLookup, statePrefix, entryPrefix)
    ) {
      return true;
    }
  }
  return false;
}

function readArchivedAgentDatabaseOwners(
  database: DatabaseSync,
  manifest: BackupManifest,
  stateDir: string,
): SqliteSnapshotOwner[] {
  const rows = readOpenClawAgentDatabaseRegistryRows(database, stateDir);
  const sourcePath = manifest.platform === "win32" ? path.win32 : path.posix;
  return rows.map((row) => ({
    archivePath: buildBackupArchivePath(
      manifest.archiveRoot,
      sourcePath.isAbsolute(row.path) ? row.path : sourcePath.join(stateDir, row.path),
    ),
    role: "agent",
    agentId: row.agent_id,
  }));
}

function assertExpectedSqliteRole(
  database: DatabaseSync,
  archivePath: string,
  expectedRole: SqliteSnapshotIdentity["role"],
): void {
  const schemaMetaTable = database
    .prepare("SELECT type FROM sqlite_schema WHERE name = 'schema_meta'")
    .get() as { type?: unknown } | undefined;
  if (schemaMetaTable?.type !== "table") {
    throw new Error(`SQLite snapshot ${archivePath} is missing the expected schema_meta table.`);
  }

  const metadata = database
    .prepare("SELECT role FROM schema_meta WHERE meta_key = 'primary'")
    .get() as { role?: unknown } | undefined;
  const actualRole = typeof metadata?.role === "string" ? metadata.role : "missing";
  if (actualRole !== expectedRole) {
    throw new Error(
      `SQLite snapshot ${archivePath} has role ${actualRole}; expected ${expectedRole}.`,
    );
  }
}

async function verifyPostgresSnapshots(
  archivePath: string,
  entries: NormalizedArchiveEntry[],
  captures: ReturnType<typeof resolvePostgresRestoreEntries>["captures"],
  spool: BackupArchiveSpool,
): Promise<void> {
  if (!captures.length) {
    return;
  }
  const paths = new Set(
    captures.flatMap(({ directoryPath, anchorPath }) => [
      anchorPath,
      ...["manifest.json", "anchor.sqlite", "database.sqlite", ".pending"].map(
        (name) => `${directoryPath}/${name}`,
      ),
    ]),
  );
  const artifacts = entries.filter((entry) => paths.has(entry.normalized));
  await assertSnapshotExtractionBudget({
    entries: artifacts,
    tempRoot: spool.tempRoot,
    postgres: true,
    spool,
  });
  const destinations = new Map<string, string>();
  for (const [index, { directoryPath, anchorPath }] of captures.entries()) {
    const captureDirectory = path.posix.join(
      "captures",
      String(index),
      path.posix.basename(directoryPath),
    );
    for (const name of ["manifest.json", "anchor.sqlite", "database.sqlite", ".pending"]) {
      destinations.set(`${directoryPath}/${name}`, path.posix.join(captureDirectory, name));
    }
    destinations.set(
      anchorPath,
      path.posix.join("anchors", String(index), path.posix.basename(anchorPath)),
    );
  }
  const materialized = await prepareDatabaseArtifacts(archivePath, spool, artifacts, destinations);
  const { readBackupEngineImage, verifyMatchedPostgresBackup } =
    await import("../snapshot/database-backup.js");
  for (const { directoryPath, anchorPath, manifestSha256 } of captures) {
    const manifestPath = materialized.get(`${directoryPath}/manifest.json`);
    const anchorPathOnDisk = materialized.get(anchorPath);
    if (!manifestPath || !anchorPathOnDisk) {
      throw new Error(`PostgreSQL backup is missing materialized artifacts: ${directoryPath}`);
    }
    if (manifestSha256 && (await sha256File(manifestPath)).digest !== manifestSha256) {
      throw new Error(`PostgreSQL capsule does not match its capture inventory: ${directoryPath}`);
    }
    const anchor = readBackupEngineImage(anchorPathOnDisk, anchorPath);
    if (anchor.engine !== "postgres") {
      throw new Error(`PostgreSQL backup has an invalid outer anchor: ${anchorPath}`);
    }
    await verifyMatchedPostgresBackup(path.dirname(manifestPath), "user-backup", anchor);
  }
}

async function verifyLocalCompanionAnchors(
  archivePath: string,
  entries: NormalizedArchiveEntry[],
  manifest: BackupManifest,
  spool: BackupArchiveSpool,
): Promise<SqliteSnapshotOwner[]> {
  if (manifest.profile !== "local-companion") {
    return [];
  }
  if (
    entries.some((entry) =>
      entry.normalized.split("/").some((part) => part.toLowerCase().endsWith(".postgres")),
    )
  ) {
    throw new Error("Local-companion checkpoint contains an undeclared PostgreSQL export.");
  }
  const anchors = (manifest.postgresAnchors ?? []).map((anchor) => ({
    sourcePath: anchor.sourcePath,
    storeId: anchor.storeId,
    namespace: anchor.namespace,
    archivePath: buildBackupArchivePath(manifest.archiveRoot, anchor.sourcePath),
  }));
  const entryLookup = buildBackupArchiveEntryPathLookup(entries);
  const artifacts = anchors.map((anchor) => {
    const entry = entryLookup.byExactPath.get(anchor.archivePath);
    const sidecar = findBackupArchiveSqliteSidecar(entryLookup, anchor.archivePath);
    if (!entry || !isRegularArchiveFile(entry.type) || sidecar) {
      throw new Error(
        `Local-companion anchor is missing, invalid, or has sidecars: ${anchor.archivePath}`,
      );
    }
    return entry;
  });
  if (!artifacts.length) {
    return [];
  }
  assertCanonicalStateAssetRoot(manifest);
  await assertSnapshotExtractionBudget({ entries: artifacts, tempRoot: spool.tempRoot, spool });
  const materialized = await prepareDatabaseArtifacts(archivePath, spool, artifacts);
  const verified: SqliteSnapshotOwner[] = [];
  for (const [index, anchor] of anchors.entries()) {
    const imagePath = materialized.get(anchor.archivePath);
    if (!imagePath) {
      throw new Error(`Local-companion anchor was not materialized: ${anchor.archivePath}`);
    }
    await assertSqliteSnapshotFileShape(imagePath, anchor.archivePath, artifacts[index]!.size!);
    using database = openNodeSqliteDatabase(imagePath, { readOnly: true });
    configureSqliteReadOnlyPragmas(database);
    assertSqliteIntegrity(database, anchor.archivePath);
    const identity = readEngineAnchorIdentity(database, anchor.archivePath);
    if (
      identity.engine !== "postgres" ||
      identity.storeId !== anchor.storeId ||
      identity.namespace !== anchor.namespace
    ) {
      throw new Error(`Local-companion PostgreSQL identity mismatch: ${anchor.archivePath}`);
    }
    const owner = manifest.sqliteSnapshots?.find(
      (snapshot) => snapshot.sourcePath === anchor.sourcePath,
    );
    if (owner) {
      verified.push({ ...owner, archivePath: anchor.archivePath });
    }
  }
  return verified;
}

async function verifySqliteSnapshots(params: {
  archivePath: string;
  entries: NormalizedArchiveEntry[];
  manifest: BackupManifest;
  postgresAnchors: ReadonlySet<string>;
  companionAnchors: ReadonlySet<string>;
  spool: BackupArchiveSpool;
  onProgress?: ReportBackupProgress;
}): Promise<SqliteSnapshotOwner[]> {
  const verifiedOwners: SqliteSnapshotOwner[] = [];
  const stateDir =
    params.manifest.paths?.stateDir ??
    params.manifest.assets.find((asset) => asset.kind === "state")?.sourcePath;
  if (!stateDir) {
    return verifiedOwners;
  }
  const stateAssetRoot = buildBackupArchivePath(params.manifest.archiveRoot, stateDir);
  const collisionLookup = buildPortableArchivePathCollisionLookup(
    params.manifest.caseCollisionGroups,
  );
  const globalOwner: SqliteSnapshotOwner = {
    archivePath: path.posix.join(stateAssetRoot, "state/openclaw.sqlite"),
    role: "global",
  };
  const declaredOwners: SqliteSnapshotOwner[] = [
    globalOwner,
    ...(params.manifest.sqliteSnapshots ?? [])
      .filter((snapshot) => snapshot.role === "agent")
      .map(({ sourcePath, role, agentId }) => ({
        role,
        agentId,
        archivePath: buildBackupArchivePath(params.manifest.archiveRoot, sourcePath),
      })),
  ];
  const initialEntries = listSqliteSnapshotEntries(
    params.entries,
    declaredOwners,
    params.postgresAnchors,
    params.companionAnchors,
    collisionLookup,
  );
  if (initialEntries.length === 0) {
    return verifiedOwners;
  }
  assertCanonicalStateAssetRoot(params.manifest);
  const tempRoot = params.spool.tempRoot;
  const batches = [initialEntries];
  if (!initialEntries.some((entry) => entry.role === "global")) {
    await params.spool.discardExcept(initialEntries);
  }
  const extractedEntries: SqliteSnapshotEntry[] = [];
  for (const sqliteEntries of batches) {
    extractedEntries.push(...sqliteEntries);
    await assertSnapshotExtractionBudget({
      entries: extractedEntries,
      tempRoot,
      spool: params.spool,
    });
    const materialized = await prepareDatabaseArtifacts(
      params.archivePath,
      params.spool,
      sqliteEntries,
    );

    for (const entry of sqliteEntries) {
      const extractedPath = materialized.get(entry.normalized);
      let database: DatabaseSync | undefined;
      try {
        if (!extractedPath) {
          throw new Error(`SQLite snapshot was not materialized: ${entry.normalized}`);
        }
        await assertSqliteSnapshotFileShape(extractedPath, entry.normalized, entry.size!);
        database = openNodeSqliteDatabase(extractedPath, {
          allowExtension: true,
          readOnly: true,
        });
        if (readEngineAnchor(database)) {
          throw new Error(
            "PostgreSQL anchor has no owned matched capsule. Re-run backup with this version on the source installation.",
          );
        }
        configureSqliteReadOnlyPragmas(database);
        await loadSqliteVecExtension({ db: database });
        params.onProgress?.({
          stage: "verify-sqlite-integrity",
          phase: "start",
          sourceBytes: entry.size,
        });
        assertSqliteIntegrity(database, entry.normalized);
        params.onProgress?.({ stage: "verify-sqlite-integrity", phase: "done", bytes: entry.size });
        if (entry.role === "agent") {
          assertOpenClawAgentDatabaseOwner(database, {
            agentId: entry.agentId,
            pathname: entry.normalized,
          });
        } else {
          assertExpectedSqliteRole(database, entry.normalized, entry.role);
        }
        verifiedOwners.push({ ...entry });
        if (entry.role === "global") {
          const agentOwners = readArchivedAgentDatabaseOwners(database, params.manifest, stateDir);
          const ownerByPath = new Map<string, SqliteSnapshotOwner>(
            declaredOwners.map((owner) => [owner.archivePath, owner]),
          );
          for (const owner of agentOwners) {
            for (const [pathname, previous] of ownerByPath) {
              if (pathname === owner.archivePath) {
                if (
                  previous.role !== "agent" ||
                  owner.role !== "agent" ||
                  previous.agentId !== owner.agentId
                ) {
                  throw new Error(
                    `SQLite snapshot has conflicting registered owners: ${owner.archivePath}`,
                  );
                }
                continue;
              }
              if (
                resolvePortableArchivePathKey(pathname) ===
                  resolvePortableArchivePathKey(owner.archivePath) &&
                !arePortableArchivePathsExplainedCollisions(
                  collisionLookup,
                  pathname,
                  owner.archivePath,
                )
              ) {
                throw new Error(
                  `SQLite snapshot has conflicting registered owners: ${owner.archivePath}`,
                );
              }
            }
            ownerByPath.set(owner.archivePath, owner);
          }
          const agentEntries = listSqliteSnapshotEntries(
            params.entries,
            agentOwners,
            params.postgresAnchors,
            params.companionAnchors,
            collisionLookup,
          ).filter(
            (candidate) => !extractedEntries.some((extracted) => extracted.raw === candidate.raw),
          );
          if (agentEntries.length > 0) {
            batches.push(agentEntries);
          }
          await params.spool.discardExcept(batches.flat());
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Backup SQLite snapshot failed verification: ${entry.normalized}. ${message}`,
          { cause: err },
        );
      } finally {
        database?.close();
      }
    }
  }
  return verifiedOwners;
}

async function verifyResolvedBackupArchive(
  archivePath: string,
  requiredSnapshots: readonly BackupSqliteSnapshotFact[],
  onProgress?: ReportBackupProgress,
) {
  let archiveStat;
  try {
    archiveStat = await fs.stat(archivePath);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      throw new Error(
        "Archive does not exist. Check the path and run `openclaw backup verify <archive>` again.",
        { cause: error },
      );
    }
    throw new Error(
      `Archive could not be inspected. ${formatErrorMessage(error)} Check the path and file permissions, then try again.`,
      { cause: error },
    );
  }
  if (!archiveStat.isFile()) {
    throw new Error(
      "Archive must be a regular file. Choose a backup archive created by `openclaw backup create` and try again.",
    );
  }

  onProgress?.({ stage: "verify-archive-read", phase: "start", totalBytes: archiveStat.size });
  onProgress?.({ stage: "verify-spool", phase: "start" });
  await using spool = new BackupArchiveSpool(onProgress);
  const listing = await listBackupArchiveEntries(archivePath, (entry, normalized) =>
    spool.capture(entry, normalized),
  ).catch((error: unknown) => {
    throw new Error(
      `Archive could not be read or parsed. ${formatErrorMessage(error)} Check the file permissions and archive integrity, then try again.`,
    );
  });
  onProgress?.({ stage: "verify-archive-read", phase: "done", bytes: archiveStat.size });
  onProgress?.({ stage: "verify-spool", phase: "done" });
  if (listing.invalidReason) {
    throw new Error(
      `Archive is not a valid OpenClaw backup. ${listing.invalidReason.replace(/[.!?]*$/u, ".")} Choose another archive or create a new one with \`openclaw backup create\`.`,
    );
  }
  if (listing.pathError) {
    throw listing.pathError;
  }
  const entries = listing.entries;
  const symbolicLinks = entries
    .filter((entry) => entry.type === "SymbolicLink")
    .map((entry) => ({ entryPath: entry.raw, linkpath: entry.linkpath }));
  const entriesByPath = new Map<string, NormalizedArchiveEntry>();
  let duplicateEntryPath: string | undefined;
  for (const entry of entries) {
    if (entriesByPath.has(entry.normalized)) {
      duplicateEntryPath ??= entry.normalized;
    }
    entriesByPath.set(entry.normalized, entry);
  }
  const normalizedEntrySet = new Set(entriesByPath.keys());

  const manifestMatches = entries.filter((entry) => isRootBackupManifestEntry(entry.normalized));
  if (manifestMatches.length !== 1) {
    throw new Error(`Expected exactly one backup manifest entry, found ${manifestMatches.length}.`);
  }
  if (duplicateEntryPath) {
    throw new Error(`Archive contains duplicate entry path: ${duplicateEntryPath}`);
  }
  const portablePathCollision = findPortableArchiveEntryPathCollision(entries);
  if (listing.manifestContent === undefined) {
    throw new Error("Backup archive manifest entry could not be resolved.");
  }

  const manifestRaw = listing.manifestContent;
  if (manifestRaw instanceof Error) {
    throw manifestRaw;
  }
  let manifest: BackupManifest;
  try {
    manifest = parseBackupManifest(manifestRaw);
  } catch (error) {
    if (portablePathCollision) {
      throw new Error(
        `Archive contains a portable path collision: ${portablePathCollision.first} and ${portablePathCollision.second}`,
        { cause: error },
      );
    }
    throw error;
  }
  verifyStateAssetRootAliases(entries, manifest);
  verifyBackupCaseCollisionGroups(entries, manifest.caseCollisionGroups);
  verifyBackupManifestEntries(manifest, normalizedEntrySet);
  const archiveRoot = normalizeArchiveRoot(manifest.archiveRoot);
  const hardlinkTargets = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type === "Link") {
      const target = normalizeArchivePath(
        entry.linkpath ?? "",
        `Archive hardlink target for ${entry.raw}`,
      );
      const resolved = isArchivePathWithin(target, archiveRoot)
        ? target
        : path.posix.join(archiveRoot, target);
      let rawTarget = entriesByPath.get(resolved)?.raw;
      if (!rawTarget && !isArchivePathWithin(target, archiveRoot)) {
        const candidates = new Set<string>();
        for (
          let parent = path.posix.dirname(entry.normalized);
          isArchivePathWithin(parent, archiveRoot);
          parent = path.posix.dirname(parent)
        ) {
          const candidate = entriesByPath.get(path.posix.join(parent, target));
          if (candidate && isRegularArchiveFile(candidate.type)) {
            candidates.add(candidate.raw);
          }
          if (parent === archiveRoot) {
            break;
          }
        }
        if (candidates.size > 1) {
          throw new Error(`Archive hardlink target is ambiguous: ${entry.raw} -> ${target}`);
        }
        rawTarget = candidates.values().next().value;
      }
      if (!rawTarget) {
        throw new Error(
          `Archive hardlink target is missing from archive entries: ${entry.raw} -> ${resolved}`,
        );
      }
      hardlinkTargets.set(entry.raw, rawTarget);
    }
  }
  const preparedSymbolicLinks: BackupSymbolicLink[] = [];
  const externalSymbolicLinks: BackupSymbolicLink[] = [];
  const symbolicLinkPaths = new Set(
    symbolicLinks.map(({ entryPath }) =>
      normalizeArchivePath(entryPath, "Archive symbolic link path"),
    ),
  );
  const portableSymbolicLinkPaths = new Set(
    [...symbolicLinkPaths].map((entryPath) => resolvePortableArchivePathKey(entryPath)),
  );
  for (const entry of entries) {
    for (
      let parent = path.posix.dirname(entry.normalized);
      parent !== ".";
      parent = path.posix.dirname(parent)
    ) {
      if (
        symbolicLinkPaths.has(parent) ||
        (portableSymbolicLinkPaths.has(resolvePortableArchivePathKey(parent)) &&
          !entriesByPath.has(parent))
      ) {
        throw new Error(`Archive entry is beneath a symbolic link: ${entry.raw}`);
      }
    }
  }
  const state =
    manifest.assets.find((asset) => asset.kind === "state") ??
    (manifest.paths?.stateDir
      ? {
          sourcePath: manifest.paths.stateDir,
          archivePath: buildBackupArchivePath(manifest.archiveRoot, manifest.paths.stateDir),
        }
      : undefined);
  for (const link of symbolicLinks) {
    const { external, ...record } = recordArchiveSymbolicLink({
      ...link,
      archiveRoot: manifest.archiveRoot,
      platform: manifest.platform,
      state,
      hasExternalLinkReport: manifest.externalSymbolicLinks !== undefined,
      assets: manifest.assets,
    });
    preparedSymbolicLinks.push(record);
    if (external) {
      externalSymbolicLinks.push(record);
    }
  }
  const reportedLinks = new Map(
    (manifest.externalSymbolicLinks ?? []).map(({ entryPath, linkpath }) => [entryPath, linkpath]),
  );
  if (
    manifest.externalSymbolicLinks !== undefined &&
    (reportedLinks.size !== externalSymbolicLinks.length ||
      externalSymbolicLinks.some(
        ({ entryPath, linkpath }) => reportedLinks.get(entryPath) !== linkpath,
      ))
  ) {
    throw new Error("Backup manifest external symbolic links do not match archive entries.");
  }
  const { captures: databaseRestoreCandidates, warnings } = resolvePostgresRestoreEntries(
    entries,
    manifest,
  );
  await verifyPostgresSnapshots(archivePath, entries, databaseRestoreCandidates, spool);
  const companionOwners = await verifyLocalCompanionAnchors(archivePath, entries, manifest, spool);
  const verifiedSnapshots = await verifySqliteSnapshots({
    archivePath,
    entries,
    manifest,
    spool,
    onProgress,
    postgresAnchors: new Set(databaseRestoreCandidates.map(({ anchorPath }) => anchorPath)),
    companionAnchors: new Set(
      (manifest.postgresAnchors ?? []).map(({ sourcePath }) =>
        buildBackupArchivePath(manifest.archiveRoot, sourcePath),
      ),
    ),
  });
  verifyBackupSqliteCoverage(manifest, requiredSnapshots, [
    ...verifiedSnapshots,
    ...companionOwners,
  ]);
  if (manifest.profile === "local-companion") {
    warnings.push(
      "Local-companion checkpoint contains no PostgreSQL rows and is not disaster recovery; restore keeps the same PostgreSQL stores and namespaces.",
    );
  }

  const result = {
    ok: true as const,
    archivePath,
    archiveRoot: manifest.archiveRoot,
    createdAt: manifest.createdAt,
    runtimeVersion: manifest.runtimeVersion,
    assetCount: manifest.assets.length,
    entryCount: entries.length,
    symlinkCount: symbolicLinks.length,
    sqliteInventoryVerified: manifest.sqliteSnapshots !== undefined,
    ...(manifest.profile ? { profile: manifest.profile } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(externalSymbolicLinks.length ? { externalSymbolicLinks } : {}),
  };

  return {
    result,
    ...resolveBackupRecoveryConfig(manifest, entries, preparedSymbolicLinks),
    manifest,
    hardlinkTargets,
    symbolicLinks: preparedSymbolicLinks,
    regularFileExtractionBytes: resolveExtractionBytes(entries),
    databaseRestoreCandidates,
  };
}

export async function prepareBackupArchive(
  archive: string,
  requiredSnapshots: readonly BackupSqliteSnapshotFact[] = [],
  onProgress?: ReportBackupProgress,
) {
  const archivePath = resolveBackupArchivePath(archive, "<archive>");
  return await verifyResolvedBackupArchive(archivePath, requiredSnapshots, onProgress).catch(
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : formatErrorMessage(error);
      throw new Error(`Backup archive verification failed: ${archivePath}. ${detail}`);
    },
  );
}

export async function verifyBackupArchive(
  archive: string,
  requiredSnapshots: readonly BackupSqliteSnapshotFact[] = [],
  onProgress?: ReportBackupProgress,
) {
  return (await prepareBackupArchive(archive, requiredSnapshots, onProgress)).result;
}

export async function backupVerifyCommand(
  runtime: RuntimeEnv,
  opts: { archive: string; json?: boolean },
): Promise<BackupVerifyResult> {
  const onProgress = createBackupProgressLogger((message) =>
    opts.json ? runtime.error(message) : runtime.log(message),
  );
  let result: BackupVerifyResult;
  try {
    result = await verifyBackupArchive(opts.archive, [], onProgress);
  } finally {
    onProgress.finish();
  }

  if (opts.json) {
    writeRuntimeJson(runtime, result);
  } else {
    runtime.log(formatResult(result));
  }
  return result;
}
