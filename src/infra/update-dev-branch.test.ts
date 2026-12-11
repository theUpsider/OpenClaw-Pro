import { describe, expect, it } from "vitest";
import type { UpdateChannel } from "./update-channels.js";
import {
  DEV_BRANCH_ENV,
  InvalidDevUpdateBranchError,
  isDevUpdateBranchExplicit,
  isGitBranchName,
  readDevUpdateBranch,
  resolveDevUpdateBranchGuard,
  resolveDevUpdateBranchRefusal,
} from "./update-dev-branch.js";

describe("readDevUpdateBranch", () => {
  it("defaults to main when unset or blank", () => {
    expect(readDevUpdateBranch({})).toEqual({ branch: "main", explicit: false });
    expect(readDevUpdateBranch({ [DEV_BRANCH_ENV]: "" })).toEqual({
      branch: "main",
      explicit: false,
    });
    expect(readDevUpdateBranch({ [DEV_BRANCH_ENV]: "   " })).toEqual({
      branch: "main",
      explicit: false,
    });
  });

  it("accepts a fork's branch and trims it", () => {
    expect(readDevUpdateBranch({ [DEV_BRANCH_ENV]: "pro/main" })).toEqual({
      branch: "pro/main",
      explicit: true,
    });
    expect(readDevUpdateBranch({ [DEV_BRANCH_ENV]: "  feature/x-1  " })).toEqual({
      branch: "feature/x-1",
      explicit: true,
    });
  });

  it.each(["a b", "-x", "a..b", "a/", "x.lock", "a@{b", "a//b", "@", "HEAD", "a:b", "a?b"])(
    "rejects the malformed override %j",
    (value) => {
      expect(() => readDevUpdateBranch({ [DEV_BRANCH_ENV]: value })).toThrow(
        InvalidDevUpdateBranchError,
      );
    },
  );

  it("rejects a path component starting with a dot", () => {
    expect(isGitBranchName("a/.hidden")).toBe(false);
    expect(isGitBranchName("a.b/c")).toBe(true);
  });
});

describe("isDevUpdateBranchExplicit", () => {
  it("reports whether the operator named the branch", () => {
    expect(isDevUpdateBranchExplicit({})).toBe(false);
    expect(isDevUpdateBranchExplicit({ [DEV_BRANCH_ENV]: "  " })).toBe(false);
    expect(isDevUpdateBranchExplicit({ [DEV_BRANCH_ENV]: "pro/main" })).toBe(true);
  });
});

describe("resolveDevUpdateBranchRefusal", () => {
  const refusal = (overrides: Partial<Parameters<typeof resolveDevUpdateBranchRefusal>[0]> = {}) =>
    resolveDevUpdateBranchRefusal({
      channel: "dev" as UpdateChannel,
      hasDevTarget: false,
      currentBranch: "pro/main",
      currentBranchUpstreamBranch: "pro/main",
      env: {},
      ...overrides,
    });

  it("does not fire for non-dev channels or an explicit dev target", () => {
    expect(refusal({ channel: "stable" })).toBeNull();
    expect(refusal({ channel: "beta" })).toBeNull();
    expect(refusal({ hasDevTarget: true })).toBeNull();
  });

  it("does not fire on a detached install or the default branch", () => {
    expect(refusal({ currentBranch: "HEAD" })).toBeNull();
    expect(refusal({ currentBranch: null })).toBeNull();
    expect(refusal({ currentBranch: "main" })).toBeNull();
  });

  it("does not fire on a named but untracked checkout (the shipped unmanaged case)", () => {
    expect(refusal({ currentBranch: "feature", currentBranchUpstreamBranch: null })).toBeNull();
  });

  it("does not fire when another branch tracks the same upstream the dev update would use", () => {
    expect(refusal({ currentBranch: "topic", currentBranchUpstreamBranch: "main" })).toBeNull();
  });

  it("refuses a fork line that was not named, with actionable guidance", () => {
    const decision = refusal();
    expect(decision?.reason).toBe("update-branch-not-configured");
    expect(decision?.message).toContain("pro/main");
    expect(decision?.message).toContain("main");
    expect(decision?.message).toContain(DEV_BRANCH_ENV);
  });

  it("allows the fork line once the operator names it", () => {
    expect(refusal({ env: { [DEV_BRANCH_ENV]: "pro/main" } })).toBeNull();
  });

  it("refuses a malformed override before any fetch", () => {
    const decision = refusal({ env: { [DEV_BRANCH_ENV]: "not a branch" } });
    expect(decision?.reason).toBe("update-branch-invalid");
    expect(decision?.message).toContain(DEV_BRANCH_ENV);
  });
});

describe("resolveDevUpdateBranchGuard", () => {
  const guard = (config: Record<string, string>, overrides: Record<string, unknown> = {}) =>
    resolveDevUpdateBranchGuard({
      channel: "dev" as UpdateChannel,
      hasDevTarget: false,
      currentBranch: "pro/main",
      readGitConfig: async (key) => config[key] ?? null,
      env: {},
      ...overrides,
    });

  it("derives the tracked upstream branch and refuses a fork line", async () => {
    const decision = await guard({
      "branch.pro/main.remote": "origin",
      "branch.pro/main.merge": "refs/heads/pro/main",
    });
    expect(decision?.reason).toBe("update-branch-not-configured");
  });

  it("tolerates an unset config key (the shipped unmanaged checkout)", async () => {
    await expect(guard({})).resolves.toBeNull();
  });
});
