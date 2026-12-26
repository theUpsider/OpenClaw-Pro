import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listProfilePauses, recordPauseCheck } from "../agents/auth-profile-pause.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { runRegisteredCli } from "../test-utils/command-runner.js";
import { registerModelsCli } from "./models-cli.js";

describe("models auth pause", () => {
  const run = (...args: string[]) =>
    runRegisteredCli({
      register: (program) => registerModelsCli(program.enablePositionalOptions()),
      argv: ["models", "auth", ...args],
    });
  const id = "example:work";
  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), "models-pause-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", dir);
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    return async () => {
      await rm(dir, { recursive: true, force: true });
    };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("replaces a deadline with a quota condition and resumes", async () => {
    const until = new Date(Date.now() + 3600000).toISOString();
    await run("pause", id, "--until", until);
    expect(listProfilePauses()).toMatchObject([{ profileId: id, until: Date.parse(until) }]);
    await run("pause", id, "--until-quota", "usedPercent", "<=", "50", "--reason", "daily budget");
    expect(listProfilePauses()).toMatchObject([
      { profileId: id, quota: { op: "<=", percent: 50 }, reason: "daily budget" },
    ]);
    await run("resume", id);
    expect(listProfilePauses()).toEqual([]);
  });

  it("shows failed checks without exposing script source", async () => {
    const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    const script = "return { fire: 1 === 2 };";
    await run("pause", id, "--trigger", script);
    await recordPauseCheck(listProfilePauses()[0], "error");
    await run("pauses");
    await run("pauses", "--json");
    expect(defaultRuntime.log).toHaveBeenCalledWith(
      expect.stringMatching(/last check: \d+.*failed/),
    );
    expect(json.mock.calls[0][0]).toMatchObject({
      pauses: [{ profileId: id, lastCheck: expect.any(Number), failed: true, hasTrigger: true }],
    });
    expect(
      JSON.stringify([json.mock.calls, vi.mocked(defaultRuntime.log).mock.calls]),
    ).not.toContain(script);
  });

  it.each([
    "",
    "--until 2000-01-01T00:00:00Z",
    "--until 2099-02-31T12:00:00Z",
    "--until 2099-02-01T12:00:00",
    "--trigger true --until 2099-02-01T12:00:00Z",
    "--until-quota remaining < 30",
    "--until-quota usedPercent = 20",
    "--until-quota usedPercent > 101",
    "--until-quota usedPercent > NaN",
  ])("rejects invalid condition: %s", async (args) => {
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });
    await expect(run("pause", id, ...(args ? args.split(" ") : []))).rejects.toMatchObject({
      code: 1,
    });
    expect(listProfilePauses()).toEqual([]);
  });
});
