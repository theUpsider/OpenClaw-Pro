import path from "node:path";
import { isWindowsDrivePath } from "@openclaw/fs-safe/archive";

export function normalizeWindowsNamespaceAlias(sourcePath: string): string {
  const slashed = sourcePath.replaceAll("\\", "/");
  const device = slashed.match(/^\/\/[?.]\/(.*)$/i);
  if (!device) {
    return sourcePath;
  }
  const rest = device[1] ?? "";
  const unc = /^UNC\/(.*)$/i.exec(rest);
  const portable = unc ? `//${unc[1] ?? ""}` : /^[A-Za-z]:\//.test(rest) ? rest : undefined;
  if (!portable) {
    return sourcePath;
  }
  return sourcePath.includes("\\") ? portable.replaceAll("/", "\\") : portable;
}

function encodeAbsolutePathForBackupArchive(sourcePath: string): string {
  const normalized = normalizeWindowsNamespaceAlias(sourcePath).replaceAll("\\", "/");
  const windowsMatch = normalized.match(/^([A-Za-z]):\/(.*)$/);
  if (windowsMatch) {
    const drive = windowsMatch[1]?.toUpperCase() ?? "UNKNOWN";
    const rest = windowsMatch[2] ?? "";
    return path.posix.join("windows", drive, rest);
  }
  if (normalized.startsWith("/")) {
    return path.posix.join("posix", normalized.slice(1));
  }
  return path.posix.join("relative", normalized);
}

export function buildBackupArchivePath(archiveRoot: string, sourcePath: string): string {
  return path.posix.join(archiveRoot, "payload", encodeAbsolutePathForBackupArchive(sourcePath));
}

function assertPortableRelativePathSyntax(
  value: string,
  label: string,
  reportedValue = value,
): void {
  if (value.startsWith("/") || isWindowsDrivePath(value)) {
    throw new Error(`${label} must be relative: ${reportedValue}`);
  }
  if (value.includes("\\")) {
    throw new Error(`${label} must use forward slashes: ${reportedValue}`);
  }
}

export function normalizeArchivePath(entryPath: string, label: string): string {
  const filename = entryPath.replace(/\/+$/u, "");
  if (!filename) {
    throw new Error(`${label} is empty.`);
  }
  assertPortableRelativePathSyntax(filename, label, entryPath);
  if (filename.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error(`${label} contains path traversal segments: ${entryPath}`);
  }

  return path.posix.normalize(filename);
}

export function normalizeArchiveRoot(rootName: string): string {
  const normalized = normalizeArchivePath(rootName, "Backup manifest archiveRoot");
  if (normalized.includes("/")) {
    throw new Error(`Backup manifest archiveRoot must be a single path segment: ${rootName}`);
  }
  return normalized;
}

export function isArchivePathWithin(child: string, parent: string): boolean {
  const relative = path.posix.relative(parent, child);
  return relative === "" || (!relative.startsWith("../") && relative !== "..");
}

export type BackupArchivePathCollisionGroup = { paths: string[] };

export function resolvePortableArchivePathKey(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

export type PortableArchivePathCollisionAnalysis = {
  all: BackupArchivePathCollisionGroup[];
  recorded: BackupArchivePathCollisionGroup[];
};

export function analyzePortableArchivePathCollisions(
  normalizedEntryPaths: Iterable<string>,
): PortableArchivePathCollisionAnalysis {
  const groups = new Map<string, Set<string>>();
  const seen = new Set<string>();
  const register = (value: string) => {
    seen.add(value);
    const key = resolvePortableArchivePathKey(value);
    let paths = groups.get(key);
    if (!paths) {
      paths = new Set();
      groups.set(key, paths);
    }
    paths.add(value);
  };
  for (const normalized of normalizedEntryPaths) {
    let pathname = normalized;
    while (pathname.length > 0 && !seen.has(pathname)) {
      register(pathname);
      const separator = pathname.lastIndexOf("/");
      if (separator === -1) {
        break;
      }
      pathname = pathname.slice(0, separator);
    }
  }
  const all: BackupArchivePathCollisionGroup[] = [];
  const recorded: BackupArchivePathCollisionGroup[] = [];
  for (const paths of groups.values()) {
    if (paths.size < 2) {
      continue;
    }
    const sortedPaths = [...paths].toSorted();
    all.push({ paths: sortedPaths });
    const parentCounts = new Map<string, number>();
    for (const pathname of sortedPaths) {
      const separator = pathname.lastIndexOf("/");
      const parent = separator === -1 ? "" : pathname.slice(0, separator);
      parentCounts.set(parent, (parentCounts.get(parent) ?? 0) + 1);
    }
    if ([...parentCounts.values()].some((count) => count >= 2)) {
      recorded.push({ paths: sortedPaths });
    }
  }
  const byKey = (left: { paths: string[] }, right: { paths: string[] }) => {
    const leftKey = resolvePortableArchivePathKey(left.paths[0] ?? "");
    const rightKey = resolvePortableArchivePathKey(right.paths[0] ?? "");
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  };
  return { all: all.toSorted(byKey), recorded: recorded.toSorted(byKey) };
}

export function collectPortableArchivePathCollisionGroups(
  normalizedEntryPaths: Iterable<string>,
): BackupArchivePathCollisionGroup[] {
  return analyzePortableArchivePathCollisions(normalizedEntryPaths).recorded;
}

export function buildPortableArchivePathCollisionLookup(
  groups: readonly BackupArchivePathCollisionGroup[] | undefined,
): ReadonlyMap<string, number> {
  const lookup = new Map<string, number>();
  for (const [index, group] of (groups ?? []).entries()) {
    for (const entryPath of group.paths) {
      lookup.set(entryPath, index);
    }
  }
  return lookup;
}

export function arePortableArchivePathsDeclaredCollisions(
  lookup: ReadonlyMap<string, number>,
  first: string,
  second: string,
): boolean {
  if (first === second) {
    return false;
  }
  const group = lookup.get(first);
  return group !== undefined && group === lookup.get(second);
}

export function arePortableArchivePathsExplainedCollisions(
  lookup: ReadonlyMap<string, number>,
  first: string,
  second: string,
): boolean {
  if (first === second) {
    return false;
  }
  const firstParts = first.split("/");
  const secondParts = second.split("/");
  if (firstParts.length !== secondParts.length) {
    return false;
  }
  for (let index = 0; index < firstParts.length; index += 1) {
    const firstPrefix = firstParts.slice(0, index + 1).join("/");
    const secondPrefix = secondParts.slice(0, index + 1).join("/");
    if (firstPrefix === secondPrefix) {
      continue;
    }
    return arePortableArchivePathsDeclaredCollisions(lookup, firstPrefix, secondPrefix);
  }
  return false;
}

export function findPortableArchiveEntryPathCollision(
  entries: readonly { normalized: string }[],
): { first: string; second: string } | undefined {
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const key = resolvePortableArchivePathKey(entry.normalized);
    const first = seen.get(key);
    if (first && first !== entry.normalized) {
      return { first, second: entry.normalized };
    }
    seen.set(key, entry.normalized);
  }
  return undefined;
}

export function findArchiveEntryBeneathSymbolicLink(params: {
  entries: Iterable<string>;
  symbolicLinks: Iterable<string>;
}): { entryPath: string; parentPath: string; symbolicLinkPath: string } | undefined {
  const entryPaths = new Set(params.entries);
  const exactLinks = new Set(params.symbolicLinks);
  const portableLinks = new Map<string, string>();
  for (const linkPath of exactLinks) {
    portableLinks.set(resolvePortableArchivePathKey(linkPath), linkPath);
  }
  for (const entryPath of entryPaths) {
    for (
      let parent = path.posix.dirname(entryPath);
      parent !== ".";
      parent = path.posix.dirname(parent)
    ) {
      if (exactLinks.has(parent)) {
        return { entryPath, parentPath: parent, symbolicLinkPath: parent };
      }
      const portableLink = portableLinks.get(resolvePortableArchivePathKey(parent));
      if (portableLink && !entryPaths.has(parent)) {
        return { entryPath, parentPath: parent, symbolicLinkPath: portableLink };
      }
    }
  }
  return undefined;
}

export type BackupSymbolicLink = { entryPath: string; linkpath: string };

export function recordArchiveSymbolicLink(params: {
  archiveRoot: string;
  entryPath: string;
  linkpath?: string;
  platform: string;
  state?: { sourcePath: string; archivePath: string };
  hasExternalLinkReport: boolean;
  assets: readonly { archivePath: string; sourcePath: string }[];
}): BackupSymbolicLink & { external: boolean | undefined } {
  if (!params.linkpath || params.linkpath.includes("\0")) {
    throw new Error(`Archive symbolic link is missing its target: ${params.entryPath}`);
  }
  const entryPath = normalizeArchivePath(params.entryPath, "Archive symbolic link path");
  const asset = params.assets.find(({ archivePath }) =>
    isArchivePathWithin(entryPath, archivePath),
  );
  if (!asset || !isArchivePathWithin(entryPath, normalizeArchiveRoot(params.archiveRoot))) {
    throw new Error(
      `Archive symbolic link is outside the declared backup assets: ${params.entryPath} -> ${params.linkpath}`,
    );
  }
  if (!params.hasExternalLinkReport) {
    assertPortableRelativePathSyntax(params.linkpath, "Archive symbolic link target");
    const target = path.posix.join(path.posix.dirname(entryPath), params.linkpath);
    if (!params.assets.some(({ archivePath }) => isArchivePathWithin(target, archivePath))) {
      throw new Error("Backup manifest external symbolic links do not match archive entries.");
    }
  } else if (!params.state) {
    throw new Error("Backup manifest is missing the symbolic-link state boundary.");
  }
  const sourcePaths = params.platform === "win32" ? path.win32 : path.posix;
  const absolute = sourcePaths.isAbsolute(params.linkpath);
  const targetPaths = absolute ? sourcePaths : path.posix;
  const target = absolute
    ? sourcePaths.normalize(params.linkpath)
    : path.posix.join(
        path.posix.dirname(entryPath),
        params.platform === "win32" ? params.linkpath.replaceAll("\\", "/") : params.linkpath,
      );
  const relative = params.state
    ? targetPaths.relative(absolute ? params.state.sourcePath : params.state.archivePath, target)
    : undefined;
  const external =
    relative === undefined
      ? undefined
      : targetPaths.isAbsolute(relative) ||
        relative === ".." ||
        relative.startsWith(`..${targetPaths.sep}`);
  return { entryPath: params.entryPath, linkpath: params.linkpath, external };
}
