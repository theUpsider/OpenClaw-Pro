// Register the shared tool mocks before any runtime dependency is evaluated.
import "./worker-session-tool-executor.test-support.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
const { workerSessionToolTestMocks, SOURCE, TARGET, PARENT, installWorkerSessionToolTestFixture } =
  await import("./worker-session-tool-executor.test-support.js");

const fixtureMocks = workerSessionToolTestMocks();
const { sessionEntries, delivered, gatewayRequest } = fixtureMocks;

// A session of one agent running on a paired device or worker.
const NODE_SOURCE = {
  agentId: "specialist",
  sessionId: "node-source-session",
  environmentId: "node-source-environment",
  ownerEpoch: 3,
  sessionKey: "agent:specialist:dashboard:node-source",
};
const MAIN_TARGET = { sessionKey: "agent:main:main", sessionId: "main-target-session" };

function crossAgentConfig(
  overrides: {
    enabled?: boolean;
    allow?: string[];
    send?: string[];
    visibility?: "self" | "tree" | "agent" | "all";
    sandbox?: "all" | "non-main";
    sandboxSessionToolsVisibility?: "spawned" | "all";
  } = {},
): OpenClawConfig {
  return {
    tools: {
      agentToAgent: {
        enabled: overrides.enabled ?? true,
        allow: overrides.allow ?? ["specialist", "main"],
      },
      sessions: { visibility: overrides.visibility ?? "all" },
    },
    agents: {
      ...(overrides.sandbox || overrides.sandboxSessionToolsVisibility
        ? {
            defaults: {
              sandbox: {
                ...(overrides.sandbox ? { mode: overrides.sandbox } : {}),
                ...(overrides.sandboxSessionToolsVisibility
                  ? { sessionToolsVisibility: overrides.sandboxSessionToolsVisibility }
                  : {}),
              },
            },
          }
        : {}),
      entries: {
        specialist: { tools: { agentToAgent: { send: overrides.send ?? ["main"] } } },
        main: {},
      },
    },
  } as OpenClawConfig;
}

afterEach(() => clearRuntimeConfigSnapshot());

describe("worker session send outside the session family", () => {
  const getFixture = installWorkerSessionToolTestFixture(fixtureMocks, {
    sourceSession: NODE_SOURCE,
  });
  let setEntry: ReturnType<typeof getFixture>["setEntry"];
  let send: ReturnType<typeof getFixture>["send"];

  beforeEach(() => {
    ({ setEntry, send } = getFixture());
    setEntry(NODE_SOURCE.sessionKey, NODE_SOURCE.sessionId);
    setEntry(MAIN_TARGET.sessionKey, MAIN_TARGET.sessionId);
    // Ownership lookups report "not owned"; only configured rules can admit.
    gatewayRequest.mockImplementation(async (request: { method: string }) => {
      if (request.method === "sessions.resolve") {
        return {};
      }
      throw new Error(`Unexpected gateway request: ${request.method}`);
    });
  });

  const sendToMain = (toolCallId: string) =>
    send(toolCallId, { sessionKey: MAIN_TARGET.sessionKey });

  it("delivers to another agent's main session when the agent-to-agent rules allow it", async () => {
    setRuntimeConfigSnapshot(crossAgentConfig());

    const result = await sendToMain("node-to-main");

    expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "ok" } });
    expect(delivered).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        args: expect.objectContaining({ sessionKey: MAIN_TARGET.sessionKey }),
        options: expect.objectContaining({
          agentId: NODE_SOURCE.agentId,
          agentSessionKey: NODE_SOURCE.sessionKey,
          agentSessionId: NODE_SOURCE.sessionId,
          expectedTargetSessionId: MAIN_TARGET.sessionId,
          expectedTargetStorePath: "/physical/session-owner.sqlite",
          idempotencyKey: expect.stringMatching(/^worker-session-send:/u),
        }),
      }),
    );
    expect(delivered.mock.calls[0]?.[0].options).not.toHaveProperty("sandboxed");
  });

  it("returns the stored result for a replayed tool call without a second effect", async () => {
    setRuntimeConfigSnapshot(crossAgentConfig());

    const first = await sendToMain("node-to-main-replay");
    const replay = await sendToMain("node-to-main-replay");

    expect(replay.resultJson).toBe(first.resultJson);
    expect(delivered).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "agent-to-agent disabled",
      config: crossAgentConfig({ enabled: false }),
      error: "Set tools.agentToAgent.enabled=true",
    },
    {
      name: "target agent missing from allow",
      config: crossAgentConfig({ allow: ["specialist", "helper"] }),
      error: "denied by tools.agentToAgent.allow",
    },
    {
      name: "send list without the target",
      config: crossAgentConfig({ send: ["helper"] }),
      error: "tools.agentToAgent.send allowlist",
    },
    {
      name: "no send rule under agent visibility",
      config: {
        tools: { sessions: { visibility: "agent" } },
        agents: { entries: { specialist: {}, main: {} } },
      } as OpenClawConfig,
      error: "tools.sessions.visibility=all",
    },
    {
      name: "sandbox spawned-session clamp",
      config: crossAgentConfig({ sandbox: "all" }),
      error: "Session send visibility is restricted",
    },
  ])("denies the send with the responsible rule: $name", async ({ config, error }) => {
    setRuntimeConfigSnapshot(config);

    const result = await sendToMain("denied-node-to-main");

    expect(JSON.parse(result.resultJson)).toMatchObject({
      details: { status: "forbidden", sessionKey: MAIN_TARGET.sessionKey },
    });
    expect(result.resultJson).toContain(error);
    expect(delivered).not.toHaveBeenCalled();
  });

  it("denies an archived target even when the rules allow it", async () => {
    setRuntimeConfigSnapshot(crossAgentConfig());
    sessionEntries.get(MAIN_TARGET.sessionKey)!.archivedAt = Date.now();

    const result = await sendToMain("archived-main");

    expect(result.resultJson).toContain("not an exact live session");
    expect(delivered).not.toHaveBeenCalled();
  });

  it("denies a target whose incarnation changed before the message effect", async () => {
    setRuntimeConfigSnapshot(crossAgentConfig());
    delivered.mockImplementationOnce(async ({ options }) => {
      setEntry(MAIN_TARGET.sessionKey, "replacement-main-session");
      return await options.callGateway({ method: "agent", params: {} });
    });

    const result = await sendToMain("replaced-main");

    expect(result.resultJson).toContain("outcome is unknown");
    expect(gatewayRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: "agent" }));
  });

  it("blocks the message effect when the rule is withdrawn during the send", async () => {
    setRuntimeConfigSnapshot(crossAgentConfig());
    let revokedCheck: unknown;
    delivered.mockImplementationOnce(async ({ options }) => {
      setRuntimeConfigSnapshot(crossAgentConfig({ send: [] }));
      try {
        return await options.callGateway({ method: "agent", params: {} });
      } catch (error) {
        revokedCheck = error;
        throw error;
      }
    });

    const result = await sendToMain("revoked-main");

    expect(String(revokedCheck)).toContain("tools.agentToAgent.send allowlist");
    // The replay rechecks the same rules and refuses instead of delivering.
    expect(result.resultJson).toContain("outcome is unknown");
    expect(delivered).toHaveBeenCalledOnce();
    expect(gatewayRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: "agent" }));
  });
});

describe.each([
  { name: "a sandboxed launched turn", sessionToolsSandboxed: true },
  { name: "an unknown launched-turn classification", sessionToolsSandboxed: null },
] as const)("worker session send from $name", ({ sessionToolsSandboxed }) => {
  // The stored row is unsandboxed (mode off); only the turn's own classification
  // can clamp. Unknown must satisfy both outcomes, so it clamps as well.
  const getFixture = installWorkerSessionToolTestFixture(fixtureMocks, {
    sourceSession: NODE_SOURCE,
    sessionToolsSandboxed,
  });

  beforeEach(() => {
    const { setEntry } = getFixture();
    setEntry(NODE_SOURCE.sessionKey, NODE_SOURCE.sessionId);
    setEntry(MAIN_TARGET.sessionKey, MAIN_TARGET.sessionId);
    gatewayRequest.mockImplementation(async (request: { method: string }) => {
      if (request.method === "sessions.resolve") {
        return {};
      }
      throw new Error(`Unexpected gateway request: ${request.method}`);
    });
  });

  it("applies the sandbox spawned-session clamp", async () => {
    setRuntimeConfigSnapshot(crossAgentConfig());

    const result = await getFixture().send("clamped-node-to-main", {
      sessionKey: MAIN_TARGET.sessionKey,
    });

    expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "forbidden" } });
    expect(result.resultJson).toContain("Session send visibility is restricted");
    expect(delivered).not.toHaveBeenCalled();
  });

  it("delivers when the sandbox session-tool visibility is all, keeping the clamp flag", async () => {
    setRuntimeConfigSnapshot(crossAgentConfig({ sandboxSessionToolsVisibility: "all" }));

    const result = await getFixture().send("unclamped-node-to-main", {
      sessionKey: MAIN_TARGET.sessionKey,
    });

    expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "ok" } });
    expect(delivered).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ options: expect.objectContaining({ sandboxed: true }) }),
    );
  });
});

describe.each([
  { name: "unknown", sessionToolsSandboxed: null, delivered: false },
  { name: "sandboxed", sessionToolsSandboxed: true, delivered: true },
] as const)(
  "worker session send to an owned non-family session with a $name classification",
  ({ sessionToolsSandboxed, delivered: expectDelivered }) => {
    // Unsandboxed `self` denies; the sandbox clamp's `tree` admits an owned row.
    // Unknown must satisfy both, so it denies; a known sandboxed turn delivers.
    const OWNED = { sessionKey: "agent:specialist:dashboard:owned", sessionId: "owned-session" };
    const getFixture = installWorkerSessionToolTestFixture(fixtureMocks, {
      sourceSession: NODE_SOURCE,
      sessionToolsSandboxed,
    });

    it("decides by every possible classification", async () => {
      const { setEntry, send } = getFixture();
      setEntry(NODE_SOURCE.sessionKey, NODE_SOURCE.sessionId);
      setEntry(OWNED.sessionKey, OWNED.sessionId, {
        sessionKey: "agent:specialist:dashboard:elsewhere",
        sessionId: "elsewhere-session",
      });
      gatewayRequest.mockImplementation(async (request: { method: string }) => {
        if (request.method === "sessions.resolve") {
          return { key: OWNED.sessionKey, agentId: NODE_SOURCE.agentId };
        }
        throw new Error(`Unexpected gateway request: ${request.method}`);
      });
      setRuntimeConfigSnapshot({
        ...crossAgentConfig(),
        tools: { sessions: { visibility: "self" } },
      } as OpenClawConfig);

      const result = await send("owned-non-family", { sessionKey: OWNED.sessionKey });

      if (expectDelivered) {
        expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "ok" } });
        expect(delivered).toHaveBeenCalledOnce();
      } else {
        expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "forbidden" } });
        expect(result.resultJson).toContain("tools.sessions.visibility=self");
        expect(delivered).not.toHaveBeenCalled();
      }
    });
  },
);

describe("worker session send whose launched sandbox tool policy withheld sessions_send", () => {
  const getFixture = installWorkerSessionToolTestFixture(fixtureMocks, {
    sourceSession: NODE_SOURCE,
    sessionToolsSandboxed: true,
    sessionToolsSandboxSendAllowed: false,
  });

  it("stays denied after a reload allows sessions_send", async () => {
    const { setEntry, send } = getFixture();
    setEntry(NODE_SOURCE.sessionKey, NODE_SOURCE.sessionId);
    setEntry(MAIN_TARGET.sessionKey, MAIN_TARGET.sessionId);
    setRuntimeConfigSnapshot(crossAgentConfig({ sandboxSessionToolsVisibility: "all" }));

    const result = await send("launch-tool-denied", { sessionKey: MAIN_TARGET.sessionKey });

    expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "forbidden" } });
    expect(result.resultJson).toContain("tools.sandbox.tools");
    expect(delivered).not.toHaveBeenCalled();
  });
});

describe.each([
  { owner: "contained", deniedBy: "contained", delivered: false },
  { owner: "contained", deniedBy: "specialist", delivered: true },
] as const)(
  "worker session send governed by sandbox owner $owner when $deniedBy denies sessions_send",
  ({ owner, deniedBy, delivered: expectDelivered }) => {
    const getFixture = installWorkerSessionToolTestFixture(fixtureMocks, {
      sourceSession: NODE_SOURCE,
      sessionToolsSandboxed: true,
      sessionToolsSandboxAgentId: owner,
    });

    it("rechecks the sandbox owner's current tool policy", async () => {
      const { setEntry, send } = getFixture();
      setEntry(NODE_SOURCE.sessionKey, NODE_SOURCE.sessionId);
      setEntry(MAIN_TARGET.sessionKey, MAIN_TARGET.sessionId);
      const config = crossAgentConfig({ sandboxSessionToolsVisibility: "all" });
      const entries = config.agents!.entries! as Record<string, Record<string, unknown>>;
      setRuntimeConfigSnapshot({
        ...config,
        agents: {
          ...config.agents,
          entries: {
            ...entries,
            contained: {},
            [deniedBy]: {
              ...entries[deniedBy],
              tools: {
                ...(entries[deniedBy]?.tools as object | undefined),
                sandbox: { tools: { deny: ["sessions_send"] } },
              },
            },
          },
        },
      } as OpenClawConfig);

      const result = await send("sandbox-owner-policy", { sessionKey: MAIN_TARGET.sessionKey });

      if (expectDelivered) {
        expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "ok" } });
      } else {
        expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "forbidden" } });
        expect(result.resultJson).toContain("tools.sandbox.tools");
        expect(delivered).not.toHaveBeenCalled();
      }
    });
  },
);

describe("worker session send from a sandboxed turn under the sandbox tool policy", () => {
  const getFixture = installWorkerSessionToolTestFixture(fixtureMocks, {
    sourceSession: NODE_SOURCE,
    sessionToolsSandboxed: true,
  });

  it("denies when the sandbox tool policy excludes sessions_send", async () => {
    const { setEntry, send } = getFixture();
    setEntry(NODE_SOURCE.sessionKey, NODE_SOURCE.sessionId);
    setEntry(MAIN_TARGET.sessionKey, MAIN_TARGET.sessionId);
    const config = crossAgentConfig({ sandboxSessionToolsVisibility: "all" });
    setRuntimeConfigSnapshot({
      ...config,
      tools: { ...config.tools, sandbox: { tools: { deny: ["sessions_send"] } } },
    } as OpenClawConfig);

    const result = await send("sandbox-tool-denied", { sessionKey: MAIN_TARGET.sessionKey });

    expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "forbidden" } });
    expect(result.resultJson).toContain("tools.sandbox.tools");
    expect(delivered).not.toHaveBeenCalled();
  });
});

describe("worker session send to another tree of the same agent", () => {
  const getFixture = installWorkerSessionToolTestFixture(fixtureMocks);

  beforeEach(() => {
    const { setEntry } = getFixture();
    setEntry(PARENT.sessionKey, PARENT.sessionId);
    setEntry(SOURCE.sessionKey, SOURCE.sessionId, PARENT);
    setEntry(TARGET.sessionKey, TARGET.sessionId, {
      sessionKey: "agent:main:dashboard:other",
      sessionId: "other-parent",
    });
    gatewayRequest.mockImplementation(async (request: { method: string }) => {
      if (request.method === "sessions.resolve") {
        return {};
      }
      throw new Error(`Unexpected gateway request: ${request.method}`);
    });
  });

  it("delivers under visibility all", async () => {
    setRuntimeConfigSnapshot({ tools: { sessions: { visibility: "all" } } });

    const result = await getFixture().send("other-tree-all");

    expect(JSON.parse(result.resultJson)).toMatchObject({ details: { status: "ok" } });
    expect(delivered).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        args: expect.objectContaining({ sessionKey: TARGET.sessionKey }),
        options: expect.objectContaining({ expectedTargetSessionId: TARGET.sessionId }),
      }),
    );
  });

  it.each([
    ["tree", "tools.sessions.visibility=tree"],
    ["self", "tools.sessions.visibility=self"],
  ] as const)("denies under visibility %s", async (visibility, error) => {
    setRuntimeConfigSnapshot({ tools: { sessions: { visibility } } });

    const result = await getFixture().send(`other-tree-${visibility}`);

    expect(result.resultJson).toContain(error);
    expect(delivered).not.toHaveBeenCalled();
  });
});
