import { setImmediate as nextTurn } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
  withTestTimeout,
} from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { bindSessionMcpStoreOwner } from "../config/sessions/session-mcp-store-admission.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { startCatalogRecoveryMcpServer } from "./agent-bundle-mcp-catalog-recovery.test-support.js";
import { createSessionMcpRuntimeManager } from "./agent-bundle-mcp-manager.js";
import {
  createSessionMcpRuntimeManager as createFixtureManager,
  getLiveRuntimeSlotCount,
  makeManagerRuntime,
  unopenedMcpConfig,
} from "./agent-bundle-mcp-manager.test-support.js";
import * as lifecycle from "./mcp-client-lifecycle.js";

const tempDirTracker = useAutoCleanupTempDirTracker(afterEach);
type RuntimeParams = Parameters<ReturnType<typeof createSessionMcpRuntimeManager>["acquire"]>[0];

async function verifyPendingDisposal(
  mode: "idle sweep" | "captured retirement" | "store retirement",
) {
  const terminate = createDeferred();
  const server = await startCatalogRecoveryMcpServer("idle-empty-successor", {
    holdTermination: terminate.promise,
  });
  const clock = createGatewaySchedulerClock(Date.now());
  const scheduler = createTestGatewayScheduler(clock.clock);
  const manager = createSessionMcpRuntimeManager({ scheduler });
  const params: RuntimeParams = {
    sessionId: "idle-empty-successor",
    sessionKey: "agent:test:idle-empty-successor",
    workspaceDir: tempDirTracker.make("mcp-idle-empty-successor-"),
    manifestRegistry: { plugins: [] },
    cfg: {
      plugins: { enabled: false },
      mcp: {
        sessionIdleTtlMs: 100,
        servers: { fixture: { url: server.url, transport: "streamable-http" } },
      },
    },
  };
  const sessionKey = expectDefined(params.sessionKey, "MCP session key");
  const source = { agentId: "test", databaseIdentity: "first" };
  const admission = {};
  bindSessionMcpStoreOwner(admission, { ...source, sessionId: params.sessionId, sessionKey });
  let sweep: Promise<void> | undefined;
  let retirement: Promise<void> | undefined;
  try {
    const original = await manager.acquire({ ...params, storeAdmission: admission });
    try {
      expect((await original.runtime.getCatalog()).tools).toHaveLength(1);
      clock.setTime(original.runtime.lastUsedAt + 100);
    } finally {
      original.releaseLease();
    }
    sweep = manager.sweepIdleRuntimes();
    await withTestTimeout(server.terminationStarted, 2_000, "MCP idle disposal did not start");

    const cfg = { plugins: { enabled: false }, mcp: { servers: {} } };
    await manager.reloadConfig({ cfg });
    if (mode === "captured retirement") {
      expect(manager.peekSession({ sessionId: params.sessionId })).toBeUndefined();
      const captured = expectDefined(
        manager.captureSessionRetirement({ sessionId: params.sessionId }),
        "pending MCP disposal",
      );
      let retired = false;
      retirement = captured
        .retire(() => {})
        .then(() => {
          retired = true;
        });
      await nextTurn();
      expect(retired).toBe(false);
    }
    const acquiring = manager.acquire({ ...params, cfg });
    if (mode === "store retirement") {
      const captured = expectDefined(
        manager.captureStoreRetirement(params.sessionId),
        "closing store",
      );
      let retired = false;
      retirement = captured(source).then(() => {
        retired = true;
      });
      await nextTurn();
      expect(retired).toBe(false);
    }
    expect(manager.resolveSessionId(sessionKey)).toBe(params.sessionId);
    terminate.resolve();
    await Promise.all([sweep, retirement]);
    const successor = await acquiring;
    try {
      expect((await successor.runtime.getCatalog()).tools).toEqual([]);
    } finally {
      successor.releaseLease();
    }
    expect(manager.listRuntimeKeys()).toEqual([]);
    expect(manager.resolveSessionId(sessionKey)).toBeUndefined();
    expect(server.terminationCount()).toBe(1);
  } finally {
    terminate.resolve();
    await Promise.allSettled([sweep, retirement]);
    try {
      await manager.disposeAll();
    } finally {
      try {
        await server.close();
      } finally {
        await scheduler.stop();
      }
    }
  }
}

it.for(["idle sweep", "captured retirement", "store retirement"] as const)(
  "forgets an empty successor binding after %s settles",
  verifyPendingDisposal,
);

it.for(["success", "failure"] as const)(
  "joins the physical close during replacement (%s)",
  async (outcome, { signal }) => {
    const original = { started: createDeferred(), finish: createDeferred() };
    const successor = { started: createDeferred(), finish: createDeferred() };
    let current = original;
    const scheduler = createTestGatewayScheduler();
    const manager = createFixtureManager({
      scheduler,
      createRuntime: async (input) => {
        const disposal = current;
        return makeManagerRuntime(input, undefined, {
          joinCleanup: async () => {
            disposal.started.resolve();
            await disposal.finish.promise;
          },
        });
      },
    });
    const params = {
      sessionId: "reused",
      workspaceDir: tempDirTracker.make("mcp-reused-session-"),
      cfg: unopenedMcpConfig,
      manifestRegistry: { plugins: [] },
    };
    try {
      await manager.getOrCreate(params);
      current = successor;
      const replacing = manager.getOrCreate({
        ...params,
        cfg: {
          ...unopenedMcpConfig,
          mcp: { servers: { fixture: { command: process.execPath, args: ["--version"] } } },
        },
      });
      await withinTest(
        awaitGateBeforeSettlement(
          original.started.promise,
          replacing,
          "replacement skipped original cleanup",
        ),
        signal,
      );
      const captured = expectDefined(manager.captureSessionRetirement(params), "original disposal");
      let joined = false;
      const retirement = captured
        .retire(() => {})
        .finally(() => {
          joined = true;
        });
      await nextTurn();
      expect(joined).toBe(false);
      if (outcome === "failure") {
        const error = new Error("original transport cleanup failed");
        const failures = Promise.all([
          expect(retirement).rejects.toBe(error),
          expect(replacing).rejects.toBe(error),
        ]);
        original.finish.reject(error);
        await failures;
        await expect(captured.retire(() => {})).rejects.toBe(error);
        return;
      }
      original.finish.resolve();
      await Promise.all([retirement, replacing]);
      const secondClose = manager.disposeSession(params.sessionId);
      await withinTest(
        awaitGateBeforeSettlement(
          successor.started.promise,
          secondClose,
          "successor cleanup was skipped",
        ),
        signal,
      );
      await withinTest(
        captured.retire(() => {}),
        signal,
      );
      successor.finish.resolve();
      await secondClose;
    } finally {
      original.finish.resolve();
      successor.finish.resolve();
      await manager.disposeAll();
      await scheduler.stop();
    }
  },
);

it.for(["confirmed", "rejected", "replacement", "reload"] as const)(
  "releases a timed-out slot only after every local close is confirmed (%s)",
  async (outcome, { signal }) => {
    const scheduler = createTestGatewayScheduler();
    const manager = createFixtureManager({ scheduler });
    const first = createDeferred();
    const last = createDeferred();
    const gates = outcome === "confirmed" ? [] : [first, last];
    const server = await startCatalogRecoveryMcpServer("first", {
      holdTermination: outcome === "confirmed" ? first.promise : undefined,
    });
    const other = await startCatalogRecoveryMcpServer("last", {
      holdTermination: outcome === "confirmed" ? last.promise : undefined,
    });
    const params: RuntimeParams = {
      sessionId: "late-close",
      workspaceDir: tempDirTracker.make("mcp-late-close-"),
      manifestRegistry: { plugins: [] },
      cfg: {
        plugins: { enabled: false },
        mcp: {
          servers: {
            first: { url: server.url, transport: "streamable-http" },
            last: { url: other.url, transport: "streamable-http" },
          },
        },
      },
    };
    const dispose = lifecycle.disposeMcpClient;
    const disposing = vi.spyOn(lifecycle, "disposeMcpClient").mockImplementation((session) => {
      const gate = gates.shift();
      if (gate) {
        const close = session.client.close.bind(session.client);
        vi.spyOn(session.client, "close").mockImplementationOnce(async () => {
          await gate.promise;
          await close();
          if (gate === last && outcome === "rejected") {
            throw new Error("local close rejected");
          }
        });
      }
      return dispose(session, 50);
    });
    try {
      const original = await manager.getOrCreate(params);
      expect((await original.getCatalog()).tools).toHaveLength(2);
      if (outcome === "replacement") {
        await expect(manager.getOrCreate({ ...params, cfg: unopenedMcpConfig })).rejects.toThrow(
          "could not confirm closure",
        );
      } else if (outcome === "reload") {
        await expect(
          manager.reloadConfig({ cfg: { plugins: { enabled: false }, mcp: { servers: {} } } }),
        ).rejects.toThrow("could not confirm closure");
      } else {
        await withinTest(manager.disposeSession(params.sessionId), signal);
      }
      const stale: unknown = await original.joinCleanup?.().catch((error: unknown) => error);
      expect(stale).toBeInstanceOf(Error);
      expect(server.terminationCount()).toBe(1);
      expect(other.terminationCount()).toBe(1);
      expect(getLiveRuntimeSlotCount(manager)).toBe(1);
      const assertBlocked = async () => {
        const refused = await manager.getOrCreate(params);
        expect((await refused.getCatalog()).diagnostics).toContainEqual(
          expect.objectContaining({
            message: expect.stringContaining("has not confirmed shutdown"),
          }),
        );
      };
      if (outcome === "reload") {
        first.resolve();
        await nextTurn();
        expect(getLiveRuntimeSlotCount(manager)).toBe(1);
        last.resolve();
        await vi.waitFor(() => expect(getLiveRuntimeSlotCount(manager)).toBe(0));
        return;
      }
      await assertBlocked();
      await manager.getOrCreate({ ...params, sessionId: "unrelated", cfg: unopenedMcpConfig });
      expect(getLiveRuntimeSlotCount(manager)).toBe(2);
      first.resolve();
      await nextTurn();
      await assertBlocked();
      expect(getLiveRuntimeSlotCount(manager)).toBe(2);
      last.resolve();
      if (outcome === "rejected") {
        await nextTurn();
        await assertBlocked();
        expect(getLiveRuntimeSlotCount(manager)).toBe(2);
        return;
      }
      await vi.waitFor(() => expect(getLiveRuntimeSlotCount(manager)).toBe(1));
      const replacement = await manager.getOrCreate(params);
      expect(manager.listRuntimeKeys()).toEqual(["late-close", "unrelated"]);
      expect(replacement).not.toBe(original);
      expect(getLiveRuntimeSlotCount(manager)).toBe(2);
      await original.joinCleanup?.();
      if (outcome === "confirmed") {
        server.allowCalls();
        const listing = replacement.getCatalog();
        await withinTest(
          awaitGateBeforeSettlement(
            Promise.all([server.recoveryListStarted, other.recoveryListStarted]),
            listing,
            "fresh catalogs did not start",
          ),
          signal,
        );
        server.releaseLists();
        other.releaseLists();
        expect((await listing).tools).toHaveLength(2);
        await expect(replacement.callTool("first", "probe", {})).resolves.toMatchObject({
          structuredContent: { revision: "first-2" },
        });
      }
      replacement.joinCleanup = async () => {
        throw stale;
      };
      await manager.disposeSession(params.sessionId);
      await nextTurn();
      await assertBlocked();
      expect(getLiveRuntimeSlotCount(manager)).toBe(2);
    } finally {
      first.resolve();
      last.resolve();
      server.releaseLists();
      other.releaseLists();
      disposing.mockRestore();
      await manager.disposeAll();
      await Promise.all([server.close(), other.close(), scheduler.stop()]);
    }
  },
);

it("keeps the slot when a runtime cannot join its cleanup", async () => {
  const scheduler = createTestGatewayScheduler();
  const manager = createFixtureManager({
    scheduler,
    createRuntime: async (params) =>
      makeManagerRuntime(params, undefined, { joinCleanup: undefined }),
  });
  const params = {
    sessionId: "no-join",
    workspaceDir: tempDirTracker.make("mcp-no-join-"),
    manifestRegistry: { plugins: [] },
    cfg: unopenedMcpConfig,
  };
  try {
    await manager.getOrCreate(params);
    await manager.disposeSession(params.sessionId);
    await manager.disposeSession(params.sessionId);
    expect(getLiveRuntimeSlotCount(manager)).toBe(1);
    expect(
      (await (await manager.getOrCreate(params)).getCatalog()).diagnostics?.[0]?.message,
    ).toContain("has not confirmed shutdown");
  } finally {
    await manager.disposeAll();
    await scheduler.stop();
  }
});
