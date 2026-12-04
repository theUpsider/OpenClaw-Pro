import fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createGitUpdateFixture,
  runFixtureGit as git,
} from "./update-runner-git-candidate.test-support.js";

const directories = useAutoCleanupTempDirTracker(afterEach);

it("refuses a dev update from a tracked fork branch before fetching or building", async () => {
  vi.stubEnv("OPENCLAW_UPDATE_DEV_BRANCH", "");
  const directory = await fs.realpath(directories.make("openclaw-git-branch-guard-"));
  const fixture = await createGitUpdateFixture(directory);
  // A fork's line: a branch that tracks its own remote branch, not the default "main".
  await git(fixture.root, "checkout", "-b", "pro/main", "origin/main");

  const result = await fixture.update();

  expect(result).toMatchObject({ status: "error", reason: "update-branch-not-configured" });
  const guard = result.steps.find((step) => step.name === "update-branch-guard");
  expect(guard?.stderrTail).toContain("pro/main");
  expect(guard?.stderrTail).toContain("OPENCLAW_UPDATE_DEV_BRANCH");
  // The refusal replaced the fetch and build: neither ran.
  expect(fixture.events).toEqual([]);
});

it("does not refuse once the operator names the branch", async () => {
  vi.stubEnv("OPENCLAW_UPDATE_DEV_BRANCH", "pro/main");
  const directory = await fs.realpath(directories.make("openclaw-git-branch-named-"));
  const fixture = await createGitUpdateFixture(directory);
  await git(fixture.root, "checkout", "-b", "pro/main", "origin/main");

  const result = await fixture.update();

  expect(result.steps.some((step) => step.name === "update-branch-guard")).toBe(false);
  expect(result.reason).not.toBe("update-branch-not-configured");
});
