/**
 * The path guard for tools that do not go through the coding-tool factory.
 *
 * Kept in its own module because the model-provider policy needs it while `agent-tools.read` already
 * imports that policy: importing the guard back from there would close a cycle.
 */
import { getToolParamsRecord, normalizeFileToolPathParam } from "./agent-tools.params.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { resolveContainerPathCandidate, resolveSandboxPathMapping } from "./path-policy.js";
import {
  isPathDenied,
  pathScopeDeniedError,
  type ResolvedPathScopePolicy,
} from "./path-scope-policy.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";

/** Normalize a path parameter that may be a single string or a list of strings. */
function collectPathParamValues(value: unknown): string[] {
  if (typeof value === "string") {
    return value.trim() ? [value] : [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
}

/** Refuse a covered path with the missing-file shape, before any root admission can speak. */
export function refuseCoveredPath(
  policy: ResolvedPathScopePolicy | undefined,
  candidatePath: string,
  cwd?: string,
): void {
  if (isPathDenied(policy, candidatePath, cwd)) {
    throw pathScopeDeniedError(candidatePath);
  }
}

/**
 * Apply the per-model path rules to a tool that takes paths but is not built by the coding tools.
 *
 * Each named parameter may be a single path or a list; a batch cannot smuggle one covered path past
 * the others, because a refusal aborts the whole call.
 */
export function wrapToolWithPathScopeGuard<TDetails = unknown>(
  tool: AnyAgentTool<TDetails>,
  options: {
    pathScopePolicy?: ResolvedPathScopePolicy;
    resolutionCwd?: string;
    pathParamKeys?: readonly string[];
    /** Present for sandboxed tools: container paths map to the host paths the rules name. */
    bridge?: SandboxFsBridge;
  },
): AnyAgentTool<TDetails> {
  if (!options.pathScopePolicy || options.pathScopePolicy.entries.length === 0) {
    return tool;
  }
  const pathParamKeys =
    options.pathParamKeys && options.pathParamKeys.length > 0 ? options.pathParamKeys : ["path"];
  return {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const record = getToolParamsRecord(args);
      for (const key of pathParamKeys) {
        for (const rawFilePath of collectPathParamValues(record?.[key])) {
          const filePath = await normalizeFileToolPathParam(
            rawFilePath,
            options.resolutionCwd ?? process.cwd(),
            options.bridge,
          );
          refuseCoveredScopePath(options.pathScopePolicy, filePath, options);
        }
      }
      return tool.execute(toolCallId, args, signal, onUpdate);
    },
  };
}

/**
 * Judge a path the way the rules are written: on the host, after the sandbox projection.
 *
 * A sandbox path that cannot be projected at all is refused while rules exist, because comparing a
 * container path with host rules would match none of them and let every covered path through.
 */
export function refuseCoveredScopePath(
  policy: ResolvedPathScopePolicy | undefined,
  value: string,
  options: { bridge?: SandboxFsBridge; resolutionCwd?: string },
): void {
  if (!policy || policy.entries.length === 0) {
    return;
  }
  const hostPath = toHostScopePath(value, options);
  if (hostPath === undefined) {
    throw pathScopeDeniedError(value);
  }
  refuseCoveredPath(policy, hostPath, options.resolutionCwd);
}

/**
 * Map a sandbox's container path onto the host location the rules are written against.
 *
 * Returns `undefined` when the bridge declares no mount table and reports no host path for this
 * path: there is then no host location to judge, and callers holding rules must refuse.
 */
export function toHostScopePath(
  value: string,
  options: { bridge?: SandboxFsBridge; resolutionCwd?: string },
): string | undefined {
  const bridge = options.bridge;
  if (!bridge) {
    return value;
  }
  // The sandboxed tools strip `@` and `file://` and let the bridge resolve the rest before any I/O,
  // so the rules must judge that same path, not the raw argument: otherwise
  // `file:///workspace/<covered>` is compared as a relative host path and matches no rule.
  const candidate = resolveContainerPathCandidate(value);
  let resolved: { containerPath: string; hostPath?: string } = { containerPath: candidate };
  try {
    resolved = bridge.resolvePath({ filePath: candidate, cwd: options.resolutionCwd });
  } catch {
    // The tool's own resolution refuses this path as well; judge the stripped spelling.
  }
  // A remote sandbox reports no host path at all, but it still declares its mount table; projecting
  // through that table is what lets the rules match there instead of comparing container to host.
  const pathMappings = bridge.pathMappings ?? [];
  const mapped = resolveSandboxPathMapping(pathMappings, resolved.containerPath);
  if (mapped) {
    return mapped.hostPath;
  }
  if (resolved.hostPath) {
    return resolved.hostPath;
  }
  // With a mount table the path simply lies outside every mount and keeps its own spelling; without
  // one and without a host path, nothing ties this path to the host namespace the rules name.
  return pathMappings.length > 0 ? resolved.containerPath : undefined;
}
