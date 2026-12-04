import fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createGitUpdateFixture,
  runFixtureGit as git,
} from "./update-runner-git-candidate.test-support.js";

const directories = useAutoCleanupTempDirTracker(afterEach);

// A fork's line: a branch that tracks its own remote branch, not the default "main".
async function checkoutForkLine(root: string) {
  await git(root, "checkout", "-b", "pro/main", "origin/main");
  await git(root, "config", "branch.pro/main.remote", "origin");
  await git(root, "config", "branch.pro/main.merge", "refs/heads/pro/main");
}

it("refuses a dev update from a tracked fork branch before fetching or building", async () => {
  vi.stubEnv("OPENCLAW_UPDATE_DEV_BRANCH", "");
  const directory = await fs.realpath(directories.make("openclaw-git-branch-guard-"));
  const fixture = await createGitUpdateFixture(directory);
  await checkoutForkLine(fixture.root);

  const result = await fixture.update();

  expect(result).toMatchObject({ status: "error", reason: "update-branch-not-configured" });
  const guard = result.steps.find((step) => step.name === "update-branch-guard");
  expect(guard?.stderrTail).toContain("pro/main");
  expect(guard?.stderrTail).toContain("OPENCLAW_UPDATE_DEV_BRANCH");
  // The refusal replaced the fetch and build: neither ran.
  expect(fixture.events).toEqual([]);
  expect(result.steps.some((step) => step.name.startsWith("git-fetch"))).toBe(false);
});

it("passes the guard once the operator names the branch", async () => {
  vi.stubEnv("OPENCLAW_UPDATE_DEV_BRANCH", "pro/main");
  const directory = await fs.realpath(directories.make("openclaw-git-branch-named-"));
  const fixture = await createGitUpdateFixture(directory);
  await checkoutForkLine(fixture.root);

  const result = await fixture.update();

  expect(result.steps.some((step) => step.name === "update-branch-guard")).toBe(false);
  // It reached the fetch for the named branch instead of being refused before it.
  expect(result.steps.some((step) => step.name.startsWith("git-fetch"))).toBe(true);
});
