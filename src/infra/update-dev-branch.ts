import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";

export const UPDATE_CHANNELS = Object.freeze(["stable", "extended-stable", "beta", "dev"] as const);

/** Release stream used to choose registry tags and update policy defaults. */
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/**
 * Env var that names the Git branch carrying a fork's development update stream
 * (for example `pro/main`). The shipped updater tracks and rebuilds this branch's
 * upstream; without it, a fork whose line is not the default is silently retargeted
 * at the upstream mirror.
 */
export const DEV_BRANCH_ENV = "OPENCLAW_UPDATE_DEV_BRANCH";
/** Branch the shipped updater targets when no override is configured. */
export const DEFAULT_UPDATE_BRANCH = "main";

/** A resolved development update branch and whether the operator named it explicitly. */
export type DevUpdateBranchResolution = { branch: string; explicit: boolean };

/** Raised when {@link DEV_BRANCH_ENV} is set to a value that is not a Git branch name. */
export class InvalidDevUpdateBranchError extends Error {
  readonly value: string;
  constructor(value: string) {
    super(
      `Invalid ${DEV_BRANCH_ENV}="${value}": expected a single Git branch name such as ` +
        `"pro/main". Unset it to use the default "${DEFAULT_UPDATE_BRANCH}".`,
    );
    this.name = "InvalidDevUpdateBranchError";
    this.value = value;
  }
}

// Git check-ref-format(1) rejects branch names with these characters or shapes, and a
// branch name is also what `git checkout -B` accepts, so an option-shaped or whitespace
// value must never reach a Git command.
export function isGitBranchName(value: string): boolean {
  if (value.length === 0 || value.length > 255 || value === "@" || value === "HEAD") {
    return false;
  }
  if (/\s/u.test(value) || containsAsciiControlCharacter(value)) {
    return false;
  }
  if (/[~^:?*[\\]/u.test(value)) {
    return false;
  }
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/")) {
    return false;
  }
  if (value.endsWith(".") || value.includes("..") || value.includes("@{") || value.includes("//")) {
    return false;
  }
  // No path component may start with "." or end with ".lock".
  if (value.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) {
    return false;
  }
  return true;
}

/** Read the configured development update branch; throws when the override is malformed. */
export function readDevUpdateBranch(
  env: NodeJS.ProcessEnv = process.env,
): DevUpdateBranchResolution {
  const raw = env[DEV_BRANCH_ENV]?.trim();
  if (!raw) {
    return { branch: DEFAULT_UPDATE_BRANCH, explicit: false };
  }
  if (!isGitBranchName(raw)) {
    throw new InvalidDevUpdateBranchError(raw);
  }
  return { branch: raw, explicit: true };
}

/** Whether the operator named the development update branch instead of the default. */
export function isDevUpdateBranchExplicit(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[DEV_BRANCH_ENV]?.trim());
}

export type DevUpdateBranchRefusal = {
  reason: "update-branch-invalid" | "update-branch-not-configured";
  message: string;
};

/**
 * Refuse a development Git update that would silently retarget the install away from the
 * branch it is on. The shipped updater fetches and rebuilds the dev branch's upstream
 * (default "main"); on a fork whose line is not "main" that silently switches to the
 * upstream mirror or a release tag and drops the fork's commits. Naming the branch with
 * {@link DEV_BRANCH_ENV} opts in; otherwise a mismatch is refused with guidance.
 *
 * The refusal only fires when the checkout's branch tracks a *different* branch than the
 * one the dev update would use. A detached release install, an explicit dev target, and a
 * checkout that is already on the resolved branch are unaffected, as is a branch that
 * tracks the same upstream the dev update would use (for example an upstream `topic`
 * branch tracking `origin/main`), and a named but untracked checkout (the shipped
 * `no-upstream` case).
 */
export function resolveDevUpdateBranchRefusal(params: {
  channel: UpdateChannel | null | undefined;
  hasDevTarget: boolean;
  currentBranch: string | null;
  /** Short branch name of `branch.<current>.merge`, or null when the branch tracks no remote. */
  currentBranchUpstreamBranch: string | null;
  env?: NodeJS.ProcessEnv;
}): DevUpdateBranchRefusal | null {
  if (params.channel !== "dev" || params.hasDevTarget) {
    return null;
  }
  let resolution: DevUpdateBranchResolution;
  try {
    resolution = readDevUpdateBranch(params.env);
  } catch (error) {
    if (error instanceof InvalidDevUpdateBranchError) {
      return { reason: "update-branch-invalid", message: error.message };
    }
    throw error;
  }
  if (resolution.explicit) {
    return null;
  }
  const current = params.currentBranch?.trim();
  if (!current || current === "HEAD" || current === resolution.branch) {
    return null;
  }
  const upstream = params.currentBranchUpstreamBranch?.trim();
  if (!upstream || upstream === resolution.branch) {
    return null;
  }
  return {
    reason: "update-branch-not-configured",
    message:
      `This checkout is on branch "${current}" (tracking "${upstream}"), but a dev update ` +
      `would switch to and rebuild "${resolution.branch}". Refusing to retarget silently. ` +
      `Set ${DEV_BRANCH_ENV}="${current}" (or your fork's line) in the Gateway's environment ` +
      `to update this branch, or run the update from a checkout on "${resolution.branch}".`,
  };
}

/** Read the branch and its tracked upstream through Git, then decide whether to refuse. */
export async function resolveDevUpdateBranchGuard(params: {
  channel: UpdateChannel | null | undefined;
  hasDevTarget: boolean;
  currentBranch: string | null;
  readGitConfig: (key: string) => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
}): Promise<DevUpdateBranchRefusal | null> {
  const branch = params.currentBranch?.trim();
  let upstreamBranch: string | null = null;
  if (branch && branch !== "HEAD") {
    const [remote, merge] = await Promise.all([
      params.readGitConfig(`branch.${branch}.remote`),
      params.readGitConfig(`branch.${branch}.merge`),
    ]);
    if (remote && merge) {
      upstreamBranch = merge.startsWith("refs/heads/") ? merge.slice("refs/heads/".length) : merge;
    }
  }
  return resolveDevUpdateBranchRefusal({
    channel: params.channel,
    hasDevTarget: params.hasDevTarget,
    currentBranch: params.currentBranch,
    currentBranchUpstreamBranch: upstreamBranch,
    ...(params.env ? { env: params.env } : {}),
  });
}
