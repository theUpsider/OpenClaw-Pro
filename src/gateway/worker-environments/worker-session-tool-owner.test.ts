import "./worker-session-tool-executor.test-support.js";
import { expect, it, vi } from "vitest";
import * as sendTool from "../../agents/tools/sessions-send-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as lookup from "../session-utils-store-worker.js";

const { createWorkerSessionToolTestFixture, SOURCE, workerSessionToolTestMocks } =
  await import("./worker-session-tool-executor.test-support.js");

const realLookup = await vi.importActual<typeof lookup>("../session-utils-store-worker.js");
const realSendTool = await vi.importActual<typeof sendTool>(
  "../../agents/tools/sessions-send-tool.js",
);

it.each([false, true])(
  "sends to the global parent and sibling (shared store=%s)",
  async (shared) => {
    const source = {
      ...SOURCE,
      agentId: shared ? "worker" : "ops",
      sessionKey: `agent:${shared ? "worker" : "ops"}:dashboard:child`,
    };
    const mocks = workerSessionToolTestMocks();

    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const fixture = await createWorkerSessionToolTestFixture(mocks, { sourceSession: source });
      const lookupSpy = vi
        .spyOn(lookup, "resolveGatewaySessionStoreTargetInWorker")
        .mockImplementation(realLookup.resolveGatewaySessionStoreTargetInWorker);
      const sendSpy = vi
        .spyOn(sendTool, "createSessionsSendTool")
        .mockImplementation(realSendTool.createSessionsSendTool);
      try {
        const cfg: OpenClawConfig = {
          session: {
            scope: "global",
            ...(shared ? { store: state.statePath("shared.sqlite") } : {}),
          },
          agents: {
            entries: { main: {}, ops: {}, worker: {} },
            ...(shared ? { defaults: { sessionStore: { agentId: "ops" } } } : {}),
          },
          tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
        };
        setRuntimeConfigSnapshot(cfg);
        const parent = { sessionKey: "global", sessionId: "ops-parent" };
        const sibling = { sessionKey: "agent:ops:dashboard:sibling", sessionId: "ops-sibling" };
        const setSession = (agentId: string, target: typeof parent, child = false) =>
          replaceSessionEntry(
            { agentId, sessionKey: target.sessionKey, storePath: cfg.session?.store },
            {
              sessionId: target.sessionId,
              updatedAt: 1,
              ...(child
                ? { parentSessionKey: parent.sessionKey, parentSessionId: parent.sessionId }
                : {}),
            },
          );
        const { setEntry, send } = fixture;
        setEntry(source.sessionKey, source.sessionId, parent);
        await setSession(source.agentId, source, true);
        await setSession("ops", sibling, true);
        await setSession("ops", parent);
        if (!shared) {
          await setSession("main", { sessionKey: "global", sessionId: "unrelated-main-parent" });
        }
        const delivered: Array<[string, string]> = [];
        mocks.gatewayRequest.mockImplementation(async (request) => {
          if (request.method === "sessions.resolve") {
            const target = await realLookup.resolveGatewaySessionStoreTargetInWorker({
              cfg,
              key: request.params.key,
              agentId: request.params.agentId,
            });
            return { key: target.canonicalKey, agentId: target.agentId };
          }
          if (request.method === "agent") {
            request.sessionMutationCommitGuard?.();
            delivered.push([request.params.agentId, request.params.sessionKey]);
            return { runId: request.params.idempotencyKey, status: "accepted" };
          }
          throw new Error(`Unexpected Gateway method: ${request.method}`);
        });
        for (const target of [parent, sibling]) {
          const result = await send(`send-${target.sessionId}`, { sessionKey: target.sessionKey });
          expect.soft(JSON.parse(result.resultJson), result.resultJson).toMatchObject({
            details: { status: "accepted" },
          });
        }
        expect(delivered).toEqual([
          ["ops", "global"],
          ["ops", sibling.sessionKey],
        ]);
      } finally {
        lookupSpy.mockRestore();
        sendSpy.mockRestore();
        await fixture.dispose();
      }
    });
  },
);

const deviceSource = {
  ...SOURCE,
  agentId: "specialist",
  sessionKey: "agent:specialist:dashboard:node",
};
const mainTarget = { agentId: "main", sessionKey: "agent:main:main", sessionId: "main-session" };
const deviceSendConfig = (send: string[]): OpenClawConfig => ({
  agents: {
    entries: { main: {}, specialist: { tools: { agentToAgent: { send } } } },
  },
  // A send-only grant under narrowed visibility, as for a Gateway session.
  tools: {
    sessions: { visibility: "agent" },
    agentToAgent: { enabled: true, allow: ["specialist", "main"] },
  },
});

async function withDeviceSendFixture(
  run: (params: {
    fixture: Awaited<ReturnType<typeof createWorkerSessionToolTestFixture>>;
    delivered: Array<[string, string]>;
    onDispatch: (hook: () => void) => void;
  }) => Promise<void>,
) {
  const mocks = workerSessionToolTestMocks();
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const fixture = await createWorkerSessionToolTestFixture(mocks, {
      sourceSession: deviceSource,
    });
    const lookupSpy = vi
      .spyOn(lookup, "resolveGatewaySessionStoreTargetInWorker")
      .mockImplementation(realLookup.resolveGatewaySessionStoreTargetInWorker);
    const sendSpy = vi
      .spyOn(sendTool, "createSessionsSendTool")
      .mockImplementation(realSendTool.createSessionsSendTool);
    try {
      setRuntimeConfigSnapshot(deviceSendConfig(["main"]));
      fixture.setEntry(deviceSource.sessionKey, deviceSource.sessionId);
      for (const session of [{ ...deviceSource, agentId: deviceSource.agentId }, mainTarget]) {
        await replaceSessionEntry(
          { agentId: session.agentId, sessionKey: session.sessionKey },
          { sessionId: session.sessionId, updatedAt: 1 },
        );
      }
      const delivered: Array<[string, string]> = [];
      let beforeGuards: (() => void) | undefined;
      mocks.gatewayRequest.mockImplementation(async (request) => {
        if (request.method === "sessions.resolve") {
          return {};
        }
        if (request.method === "agent") {
          beforeGuards?.();
          // Both final admission guards the send tool can attach.
          request.sessionMutationCommitGuard?.();
          request.assertDispatchCurrent?.();
          delivered.push([request.params.agentId, request.params.sessionKey]);
          return { runId: request.params.idempotencyKey, status: "accepted" };
        }
        throw new Error(`Unexpected Gateway method: ${request.method}`);
      });
      await run({ fixture, delivered, onDispatch: (hook) => (beforeGuards = hook) });
    } finally {
      lookupSpy.mockRestore();
      sendSpy.mockRestore();
      await fixture.dispose();
    }
  });
}

it("sends from a device session to another agent's main session under the real send rules", async () => {
  await withDeviceSendFixture(async ({ fixture, delivered }) => {
    const accepted = await fixture.send("node-to-main", { sessionKey: mainTarget.sessionKey });
    expect(JSON.parse(accepted.resultJson), accepted.resultJson).toMatchObject({
      details: { status: "accepted" },
    });
    expect(delivered).toEqual([[mainTarget.agentId, mainTarget.sessionKey]]);

    // The same rules deny once the requester's send list drops the target.
    setRuntimeConfigSnapshot(deviceSendConfig([]));
    const denied = await fixture.send("node-to-main-denied", { sessionKey: mainTarget.sessionKey });
    expect(JSON.parse(denied.resultJson)).toMatchObject({ details: { status: "forbidden" } });
    expect(denied.resultJson).toContain("tools.agentToAgent.send allowlist");
    expect(delivered).toHaveLength(1);
  });
});

it("does not deliver a device session send whose rule is withdrawn at dispatch", async () => {
  await withDeviceSendFixture(async ({ fixture, delivered, onDispatch }) => {
    onDispatch(() => setRuntimeConfigSnapshot(deviceSendConfig([])));

    const result = await fixture.send("node-to-main-revoked", {
      sessionKey: mainTarget.sessionKey,
    });

    expect(JSON.parse(result.resultJson), result.resultJson).not.toMatchObject({
      details: { status: "accepted" },
    });
    expect(delivered).toEqual([]);
  });
});
