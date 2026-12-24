import { beforeEach, describe, expect, it, vi } from "vitest";

const latest = vi.hoisted(() => vi.fn());
// mock-isolation: the helper is judged against one injected run, not the live registry.
vi.mock("./subagent-registry-read.js", () => ({
  getLatestLiveSubagentRunByChildSessionKey: latest,
}));

const { withSubagentTaskToolGrant } = await import("./subagent-task-tool-grant.js");

const grant = { pluginId: "workboard", toolNames: ["workboard_complete"] };
const paused = {
  pluginToolGrant: grant,
  pauseReason: "sessions_yield",
  execution: { endedAt: 1, startedByPluginId: "workboard" },
  childSessionIdentity: { sessionId: "session-1" },
};
const wake = { sessionKey: "agent:main:subagent:card", sessionId: "session-1" };

describe("subagent task tool grant", () => {
  beforeEach(() => latest.mockReset());

  it("restores the grant on the turn that wakes a yielded task", () => {
    latest.mockReturnValue(paused);
    expect(withSubagentTaskToolGrant(wake)).toEqual({ ...wake, runtimePluginToolGrant: grant });
  });

  it.each([
    ["a finished task", { ...paused, pauseReason: undefined }],
    ["a reset session", { ...paused, childSessionIdentity: { sessionId: "other" } }],
    ["an unidentified session", { ...paused, childSessionIdentity: undefined }],
    ["another owner", { ...paused, execution: { endedAt: 1, startedByPluginId: "other" } }],
  ])("grants nothing for %s", (_label, run) => {
    latest.mockReturnValue(run);
    expect(withSubagentTaskToolGrant(wake)).toBe(wake);
  });
});
