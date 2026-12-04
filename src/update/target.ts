import path from "node:path";
import { readArchiveEntry } from "../infra/archive.js";
import { packNpmSpecToArchive, withInstallWorkspace } from "../infra/install-source-utils.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { fetchNpmTagVersion, resolveNpmChannelTag } from "../infra/update-check.js";
import { resolveDevUpdateBranchGuard } from "../infra/update-dev-branch.js";
import {
  canResolveRegistryVersionForPackageTarget,
  resolveGlobalInstallSpec,
} from "../infra/update-global.js";
import { fetchGitUpdateTarget, selectChannelTag } from "../infra/update-runner-git-target.js";
import type { RunStepOptions } from "../infra/update-runner-types.js";
import type { UpdateStepResult } from "../infra/update-step-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";

export type UpdateTarget =
  | { kind: "git"; checkout: string; sha: string; version: string }
  | {
      kind: "package";
      spec: string;
      version: string;
      engines?: { node?: string };
      schemaVersions?: OpenClawSchemaVersions;
      archivePath?: string;
    };

/** The check command and launcher readiness sender were introduced together. */
export async function gitTargetSupportsReleaseUpdates(
  checkout: string,
  sha: string,
  timeoutMs: number,
): Promise<boolean> {
  const result = await runCommandWithTimeout(
    ["git", "-C", checkout, "cat-file", "-e", `${sha}:src/update/check-release.ts`],
    { timeoutMs },
  );
  return result.code === 0;
}

/** Resolve once; preparation and engine checks consume the same pinned target. */
export async function resolveTarget(params: {
  kind: UpdateTarget["kind"];
  channel: UpdateChannel;
  checkout?: string;
  tag?: string;
  sha?: string;
  timeoutMs?: number;
  /** Owned for the whole preparation, so local source metadata and code use one archive. */
  archiveWorkspace?: string;
}): Promise<UpdateTarget> {
  const timeoutMs = params.timeoutMs ?? 120_000;
  if (params.kind === "package") {
    if (params.sha) {
      throw new Error("A Git SHA requires a Git install.");
    }
    const requestedTag = params.tag ?? "latest";
    let spec = resolveGlobalInstallSpec({ packageName: "openclaw", tag: requestedTag });
    if (!canResolveRegistryVersionForPackageTarget(spec) || spec !== `openclaw@${requestedTag}`) {
      // Packing uses a private workspace; local artifact paths belong to the invoking cwd.
      if (spec.startsWith("file:")) {
        spec = `file:${path.resolve(spec.slice(5))}`;
      } else if (spec.startsWith(".") || path.isAbsolute(spec)) {
        spec = path.resolve(spec);
      }
      const readTarget = async (cwd: string): Promise<UpdateTarget> => {
        const packed = await packNpmSpecToArchive({
          spec,
          cwd,
          timeoutMs,
          workTimeoutMs: timeoutMs,
        });
        if (!packed.ok) {
          throw new Error(packed.error);
        }
        const manifest: { name?: string; version?: string; engines?: { node?: string } } =
          JSON.parse(
            (
              await readArchiveEntry(packed.archivePath, "package/package.json", {
                maxBytes: 1024 * 1024,
              })
            ).toString("utf8"),
          );
        if (manifest.name !== "openclaw" || !manifest.version) {
          throw new Error("The update artifact must contain the openclaw package and a version.");
        }
        return {
          kind: "package",
          spec,
          ...(params.archiveWorkspace ? { archivePath: packed.archivePath } : {}),
          version: manifest.version,
          engines: manifest.engines ?? {},
          schemaVersions: parsePackageOpenClawSchemaVersions(manifest),
        };
      };
      return params.archiveWorkspace
        ? await readTarget(params.archiveWorkspace)
        : await withInstallWorkspace("openclaw-update-target-", readTarget);
    }
    const selected = params.tag
      ? await fetchNpmTagVersion({ tag: params.tag, timeoutMs })
      : await resolveNpmChannelTag({ channel: params.channel, timeoutMs });
    if (!selected.version) {
      throw new Error(selected.error ?? "No release is available for this channel.");
    }
    return {
      kind: "package",
      spec: `openclaw@${selected.version}`,
      version: selected.version,
      engines: selected.metadata?.nodeEngine ? { node: selected.metadata.nodeEngine } : undefined,
      schemaVersions: selected.metadata?.schemaVersions,
    };
  }
  if (!params.checkout) {
    throw new Error("Git updates require a checkout.");
  }
  if (params.channel === "extended-stable") {
    throw new Error("unsupported_git_channel");
  }
  const checkout = params.checkout;
  const git = async (...args: string[]) => {
    const result = await runCommandWithTimeout(["git", "-C", checkout, ...args], {
      timeoutMs,
      killProcessTree: true,
    });
    if (result.code !== 0) {
      throw new Error(`git ${args[0]} failed: ${result.stderr.slice(-8192)}`);
    }
    return result.stdout.trim();
  };
  const steps: UpdateStepResult[] = [];
  const step = (name: string, argv: string[], cwd: string): RunStepOptions => ({
    name,
    argv,
    cwd,
    timeoutMs,
    runCommand: runCommandWithTimeout,
    stepIndex: steps.length,
    totalSteps: 1,
    results: steps,
  });
  // Refuse a dev update that would silently retarget the install away from its own line
  // (this is the release route used by `openclaw update` and by `gateway update.run`).
  const updateBranchRefusal = await resolveDevUpdateBranchGuard({
    channel: params.channel,
    hasDevTarget: params.sha !== undefined || params.tag !== undefined,
    currentBranch: await git("rev-parse", "--abbrev-ref", "HEAD"),
    readGitConfig: async (key) => {
      const result = await runCommandWithTimeout(["git", "-C", checkout, "config", "--get", key], {
        timeoutMs,
        killProcessTree: true,
      });
      return result.code === 0 ? result.stdout.trim() || null : null;
    },
  });
  if (updateBranchRefusal) {
    steps.push({
      name: "update-branch-guard",
      command: "git rev-parse --abbrev-ref HEAD",
      cwd: checkout,
      durationMs: 0,
      exitCode: 1,
      stderrTail: updateBranchRefusal.message,
    });
    throw new Error(`${updateBranchRefusal.reason}: ${updateBranchRefusal.message}`);
  }
  const explicit = params.sha ?? params.tag;
  const fetched = await fetchGitUpdateTarget({
    root: checkout,
    channel: params.sha ? "dev" : params.tag ? "stable" : params.channel,
    ...(params.sha ? { devTarget: { mode: "detached" as const, ref: params.sha } } : {}),
    name: "fetch",
    step,
    workStep: step,
    steps,
  });
  if (!fetched.ok) {
    throw new Error(steps.at(-1)?.stderrTail || fetched.reason || "Git target fetch failed.");
  }
  const ref =
    explicit ??
    (params.channel === "dev"
      ? (fetched.devSource?.revision ?? fetched.devSource?.mergeRef)
      : selectChannelTag((await git("tag", "--list", "v*")).split("\n"), params.channel));
  if (!ref) {
    throw new Error("No Git release is available for this channel.");
  }
  const sha = await git("rev-parse", "--verify", `${ref}^{commit}`);
  const manifest: { version: string } = JSON.parse(await git("show", `${sha}:package.json`));
  return { kind: "git", checkout, sha, version: manifest.version };
}
