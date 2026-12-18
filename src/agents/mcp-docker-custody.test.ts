import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseMcpDockerCommand } from "./mcp-docker-command.js";

const mocks = vi.hoisted(() => ({
  runExec: vi.fn(),
  release: vi.fn(),
  stateDir: "",
}));

// mock-isolation: Docker exec is captured so custody decisions are asserted without spawning processes.
vi.mock("../process/exec.js", () => ({
  runExec: mocks.runExec,
  runUtf8CommandWithTimeout: vi.fn(),
}));
// mock-isolation: The state directory is injected so custody paths stay inside the test fixture.
vi.mock("../config/state-dir.js", () => ({ resolveStateDir: () => mocks.stateDir }));
// mock-isolation: The state SQLite path is derived from the injected fixture directory, not the real state root.
vi.mock("../state/openclaw-state-db.paths.js", () => ({
  resolveOpenClawStateSqlitePath: () => path.join(mocks.stateDir, "state.sqlite"),
}));
// mock-isolation: Gateway state-owner custody is faked so release/assert behaviour is observed directly.
vi.mock("../infra/gateway-state-owner.js", () => ({
  captureGatewayStateOwner: () => ({ ownerId: "owner-1", assertCurrent: () => {} }),
  tryBorrowGatewayStateOwner: () => ({ assertCurrent: () => {}, release: mocks.release }),
}));
vi.mock("../infra/gateway-lock-payload.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-lock-payload.js")>()),
  readGatewayLockProcessNamespace: () => ({
    host: "host",
    platform: "linux",
    identity: "boot",
    pidNsInode: 1,
  }),
}));
vi.mock("@openclaw/proc-safe/identity", () => ({
  readProcessIdentity: (pid: number) => ({ pid, startTimeMicros: 1, exited: false }),
}));
// mock-isolation: Executable resolution is pinned to a fake docker path so the launch never probes the host.
vi.mock("../infra/executable-path.js", () => ({
  resolveExecutablePath: () => "/usr/bin/docker",
}));

const { prepareMcpDockerLaunch } = await import("./mcp-docker-custody.js");

const containerId = "a".repeat(64);

function dockerTimeout(): Error {
  return Object.assign(new Error("Command timed out"), { timedOut: true, stdout: "", stderr: "" });
}

function missingContainer(): Error {
  return Object.assign(new Error("Command exited with code 1"), {
    stderr: `Error: No such container: ${containerId}`,
  });
}

type DockerDaemon = {
  labels: Record<string, string>;
  removed: boolean;
  /** Commands that time out while the daemon is saturated. */
  saturated: (args: string[]) => boolean;
};

function installDaemon(daemon: DockerDaemon) {
  mocks.runExec.mockImplementation(async (_command: string, args: string[]) => {
    if (daemon.saturated(args)) {
      throw dockerTimeout();
    }
    switch (args[0]) {
      case "context":
        return { stdout: "default\n", stderr: "" };
      case "info":
        return { stdout: "daemon-1\n", stderr: "" };
      case "inspect":
        if (daemon.removed) {
          throw missingContainer();
        }
        return {
          stdout: JSON.stringify({ Id: containerId, Config: { Labels: daemon.labels } }),
          stderr: "",
        };
      case "stop":
      case "rm":
        daemon.removed = true;
        return { stdout: `${containerId}\n`, stderr: "" };
      default:
        throw new Error(`unexpected docker command: ${args.join(" ")}`);
    }
  });
}

async function launchWithPublishedContainer() {
  const parsed = parseMcpDockerCommand("docker", ["run", "-i", "--rm", "example/mcp:1"]);
  if (parsed.kind !== "docker") {
    throw new Error("expected a docker launch");
  }
  const launch = await prepareMcpDockerLaunch(parsed, {});
  const labels: Record<string, string> = {};
  for (let index = 0; index < launch.args.length; index += 1) {
    if (launch.args[index] === "--label") {
      const [key, ...value] = launch.args[index + 1]!.split("=");
      labels[key!] = value.join("=");
    }
  }
  const cidfile = launch.args[launch.args.indexOf("--cidfile") + 1]!;
  await fs.writeFile(cidfile, `${containerId}\n`);
  return { launch, labels };
}

type Outcome = { ok: true } | { ok: false; error: unknown };

async function settle(promise: Promise<void>, stepMs: number, maxSteps: number) {
  const state: { outcome?: Outcome } = {};
  void promise.then(
    () => (state.outcome = { ok: true }),
    (error: unknown) => (state.outcome = { ok: false, error }),
  );
  for (let step = 0; step < maxSteps && !state.outcome; step += 1) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  return state.outcome;
}

function failure(outcome: Outcome | undefined): string {
  expect(outcome?.ok).toBe(false);
  return String((outcome as { error: unknown }).error);
}

describe("Docker MCP cleanup custody", () => {
  beforeEach(async () => {
    mocks.stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-mcp-custody-test-"));
    mocks.runExec.mockReset();
    mocks.release.mockReset();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(mocks.stateDir, { recursive: true, force: true });
  });

  it("retries cleanup after transient daemon timeouts and then releases state ownership", async () => {
    const daemon: DockerDaemon = { labels: {}, removed: false, saturated: () => false };
    installDaemon(daemon);
    const { launch, labels } = await launchWithPublishedContainer();
    daemon.labels = labels;
    // Load spike: the daemon answers nothing for the first probes, then recovers.
    let saturatedCalls = 3;
    daemon.saturated = () => saturatedCalls-- > 0;

    const outcome = await settle(launch.close(Promise.resolve()), 1_000, 120);

    expect(outcome).toEqual({ ok: true });
    expect(daemon.removed).toBe(true);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it("keeps failing closed on non-transient cleanup refusals without retrying", async () => {
    const daemon: DockerDaemon = { labels: {}, removed: false, saturated: () => false };
    installDaemon(daemon);
    const { launch, labels } = await launchWithPublishedContainer();
    daemon.labels = { ...labels, "openclaw.mcp.launch": "someone-else" };

    const outcome = await settle(launch.close(Promise.resolve()), 1_000, 5);

    expect(failure(outcome)).toContain("labels changed");
    expect(mocks.runExec.mock.calls.filter(([, args]) => args[0] === "inspect")).toHaveLength(1);
    expect(daemon.removed).toBe(false);
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it("stops retrying when shutdown forces the launch closed", async () => {
    const daemon: DockerDaemon = { labels: {}, removed: false, saturated: () => false };
    installDaemon(daemon);
    const { launch, labels } = await launchWithPublishedContainer();
    daemon.labels = labels;
    daemon.saturated = () => true;

    const closing = launch.close(Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);
    launch.force();
    const outcome = await settle(closing, 0, 20);

    expect(failure(outcome)).toContain("Command timed out");
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it("reports unconfirmed cleanup once the retry budget is exhausted", async () => {
    const daemon: DockerDaemon = { labels: {}, removed: false, saturated: () => false };
    installDaemon(daemon);
    const { launch, labels } = await launchWithPublishedContainer();
    daemon.labels = labels;
    daemon.saturated = () => true;

    const outcome = await settle(launch.close(Promise.resolve()), 60_000, 40);

    expect(failure(outcome)).toContain("Command timed out");
    expect(daemon.removed).toBe(false);
    expect(mocks.release).not.toHaveBeenCalled();
  });
});
