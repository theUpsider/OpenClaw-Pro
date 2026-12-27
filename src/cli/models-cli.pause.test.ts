import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as gateway from "../gateway/call.js";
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
  beforeEach(() => {
    vi.spyOn(gateway, "callGateway").mockResolvedValue({});
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  function rpc(method: string, params: Record<string, unknown>) {
    return expect.objectContaining({
      method: "models.auth." + method,
      scopes: ["operator.admin"],
      params,
    });
  }

  it("sends pause conditions and resume to the Gateway", async () => {
    const until = new Date(Date.now() + 3600000).toISOString();
    await run("pause", id, "--until", until);
    expect(gateway.callGateway).toHaveBeenLastCalledWith(
      rpc("pause", { profileId: id, until: Date.parse(until) }),
    );
    await run("pause", id, "--until-quota", "usedPercent", "<=", "50", "--reason", "daily budget");
    expect(gateway.callGateway).toHaveBeenLastCalledWith(
      rpc("pause", { profileId: id, quota: { op: "<=", percent: 50 }, reason: "daily budget" }),
    );
    await run("pause", id, "--until-automation", "weather");
    expect(gateway.callGateway).toHaveBeenLastCalledWith(
      rpc("pause", { profileId: id, automation: { jobId: "weather", after: expect.any(Number) } }),
    );
    await run("resume", id);
    expect(gateway.callGateway).toHaveBeenLastCalledWith(rpc("resume", { profileId: id }));
  });

  it.each([["pauses"], ["pause", id, "--trigger", "return {fire:false}"], ["resume", id]])(
    "fails %s when denied",
    async (...args) => {
      vi.mocked(gateway.callGateway).mockRejectedValueOnce(new Error("admin required"));
      await expect(run(...args)).rejects.toMatchObject({ code: 1 });
      expect(defaultRuntime.log).not.toHaveBeenCalled();
    },
  );

  it("shows failed checks without exposing script source", async () => {
    const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    const script = "return { fire: 1 === 2 };";
    await run("pause", id, "--trigger", script);
    expect(gateway.callGateway).toHaveBeenLastCalledWith(
      rpc("pause", { profileId: id, trigger: script }),
    );
    vi.mocked(gateway.callGateway).mockResolvedValue({
      pauses: [{ profileId: id, lastCheck: Date.now(), failed: true, hasTrigger: true }],
    });
    await run("pauses");
    await run("pauses", "--json");
    expect(gateway.callGateway).toHaveBeenLastCalledWith(rpc("pauses", {}));
    expect(defaultRuntime.log).toHaveBeenCalledWith(
      expect.stringMatching(/last check: \d+.*failed/),
    );
    expect(json.mock.calls[0]?.[0]).toMatchObject({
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
    await expect(run("pause", id, ...(args ? args.split(" ") : []))).rejects.toMatchObject({
      code: 1,
    });
    expect(gateway.callGateway).not.toHaveBeenCalled();
  });
});
