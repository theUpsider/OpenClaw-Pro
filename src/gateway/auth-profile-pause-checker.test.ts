import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProfilePause } from "../agents/auth-profile-pause.js";
import { checkProfilePauses } from "./auth-profile-pause-checker.js";

const { list, record, usage, headless } = vi.hoisted(() => ({
  list: vi.fn<() => ProfilePause[]>(),
  record: vi.fn(),
  usage: vi.fn(),
  headless: vi.fn(),
}));
// mock-isolation: Keep pause reads and writes in the test fixture, away from persistent state.
vi.mock("../agents/auth-profile-pause.js", () => ({
  listProfilePauses: list,
  recordPauseCheck: record,
}));
// mock-isolation: Resolve only the fixture agent, never the local agent directories.
vi.mock("../agents/agent-scope-config.js", () => ({
  listAgentIds: () => ["main"],
  resolveAgentDir: (_cfg: unknown, id: string) => id,
}));
// mock-isolation: Never open a real credential store in checker tests.
vi.mock("../agents/auth-profiles.js", () => ({
  ensureAuthProfileStoreAsync: async () => ({
    profiles: { "openai:second": { provider: "openai", type: "oauth" } },
  }),
}));
// mock-isolation: Use controlled quota snapshots without contacting providers.
vi.mock("../infra/provider-usage.load.js", () => ({ loadProviderUsageSummary: usage }));
const base = { profileId: "openai:second", id: "pause" };
const run = (signal = new AbortController().signal) => checkProfilePauses(() => ({}), signal);

beforeEach(() => {
  vi.stubEnv("OPENCLAW_SKIP_CRON", "0");
  vi.stubEnv("OPENCLAW_DISABLE_CRON_HOST_EXECUTION", "0");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

// mock-isolation: Simulate runner results without executing trigger code.
vi.mock("../agents/code-mode-headless.js", () => ({ runCodeModeScriptHeadless: headless }));
// mock-isolation: Keep headless catalog registration out of the global registry.
vi.mock("../agents/tool-search-catalog.js", () => ({
  createToolSearchCatalogRef: () => ({}),
  registerHeadlessToolSearchCatalog: vi.fn(),
  clearToolSearchCatalog: vi.fn(),
}));
// mock-isolation: Keep trigger state disconnected from the persistent cron namespace.
vi.mock("../cron/trigger-script-headless.js", () => ({ triggerStateNamespace: vi.fn() }));

it("requires a boolean fire from the automation condition and fails closed on runner errors", async () => {
  const rows = [
    "return {fire:true};",
    "return {fire:false};",
    "return {fire:'true'};",
    "throw Error();",
    "emitJson({fire:true});",
  ].map((trigger, i) => ({ profileId: base.profileId, trigger, id: String(i) }));
  for (const fire of [true, false, "true"]) {
    headless.mockResolvedValueOnce({ status: "completed", output: [], value: { fire } });
  }
  headless.mockResolvedValueOnce({ status: "failed", error: "failed" });
  headless.mockResolvedValueOnce({
    status: "completed",
    output: [{ type: "json", value: { fire: true } }],
  });
  list.mockReturnValue(rows);
  await run();
  expect(headless.mock.calls.map(([request]) => request.code)).toEqual(
    rows.map((row) => row.trigger),
  );
  expect(record.mock.calls.map(([, result]) => result)).toEqual([
    "fire",
    "wait",
    "error",
    "error",
    "error",
  ]);
});

it("respects disabled automation triggers", async () => {
  list.mockReturnValue([{ ...base, trigger: "return {fire:true};" }]);
  await checkProfilePauses(
    () => ({ cron: { triggers: { enabled: false } } }),
    new AbortController().signal,
  );
  expect(headless).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledWith(expect.anything(), "error");
});

it.each([
  ["<", "wait"],
  ["<=", "fire"],
  [">", "wait"],
  [">=", "fire"],
] as const)("checks the largest profile window with %s", async (op, expected) => {
  const pause = { ...base, quota: { op, percent: 60 } };
  list.mockReturnValue([pause]);
  usage.mockResolvedValue({
    providers: [
      {
        provider: "openai",
        authProfileId: base.profileId,
        windows: [{ usedPercent: 60 }, { usedPercent: 20 }],
      },
    ],
  });
  await run();
  expect(usage).toHaveBeenCalledWith(
    expect.objectContaining({ providers: ["openai"], requiredAuthProfileId: base.profileId }),
  );
  expect(record).toHaveBeenCalledWith(pause, expected);
});

it("leaves failures paused, skips deadlines and continues after errors", async () => {
  const quota = { op: "<", percent: 90 } as const;
  list.mockReturnValue([
    { ...base, until: Date.now() + 5000 },
    ...Array.from({ length: 4 }, (_, i) => ({ ...base, id: String(i), quota })),
  ]);
  usage
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ providers: [] })
    .mockResolvedValueOnce({
      providers: [{ provider: "openai", authProfileId: base.profileId, windows: [] }],
    })
    .mockResolvedValueOnce({
      providers: [
        { provider: "openai", authProfileId: base.profileId, windows: [{ usedPercent: 0 }] },
      ],
    });
  await run();
  expect(record.mock.calls.map(([, result]) => result)).toEqual([
    "error",
    "error",
    "error",
    "fire",
  ]);
});

it("does not settle after the gateway stops", async () => {
  const controller = new AbortController();
  list.mockReturnValue([{ ...base, quota: { op: "<", percent: 50 } }]);
  usage.mockImplementationOnce(() => {
    controller.abort();
    return { providers: [] };
  });
  await run(controller.signal);
  expect(record).not.toHaveBeenCalled();
});

it("waits for a fresh authorized automation trigger and fails closed on missing jobs", async () => {
  const pause = { ...base, automation: { jobId: "weather", after: 123 } };
  list.mockReturnValue([pause]);
  for (const state of [undefined, {}, { lastTriggerFireAtMs: 123 }, { lastTriggerFireAtMs: 124 }]) {
    await checkProfilePauses(
      () => ({}),
      new AbortController().signal,
      (id) => (id === "weather" ? state : undefined),
    );
  }
  expect(record.mock.calls.map(([, result]) => result)).toEqual(["error", "wait", "wait", "fire"]);
});

it("never resumes from another profile's usage", async () => {
  const pause = { ...base, quota: { op: "<", percent: 90 } as const };
  list.mockReturnValue([pause]);
  usage.mockResolvedValueOnce({
    providers: [
      { provider: "openai", authProfileId: "openai:other", windows: [{ usedPercent: 1 }] },
    ],
  });
  await run();
  expect(record).toHaveBeenCalledWith(pause, "error");
});
