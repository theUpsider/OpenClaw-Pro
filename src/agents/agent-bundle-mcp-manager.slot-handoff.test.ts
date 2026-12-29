import { afterEach, expect, it } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { McpCleanupFailures } from "./agent-bundle-mcp-cleanup.js";
import {
  createSessionMcpRuntimeManager,
  getLiveRuntimeSlotCount,
  unopenedMcpConfig,
} from "./agent-bundle-mcp-manager.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.for(["reload", "late confirmation"] as const)(
  "keeps the replacement slot when %s finishes joining the empty predecessor",
  async (mode, { signal }) => {
    const scheduler = createTestGatewayScheduler();
    const manager = createSessionMcpRuntimeManager({ scheduler });
    const params = {
      sessionId: "slot-handoff",
      workspaceDir: tempDirs.make("mcp-slot-handoff-"),
      manifestRegistry: { plugins: [] },
      cfg: unopenedMcpConfig,
    };
    const confirmation = createDeferred<boolean>();
    const joining = createDeferred();
    const finish = createDeferred();
    try {
      const original = await manager.getOrCreate(params);
      const cleanup = new McpCleanupFailures();
      if (mode === "late confirmation") {
        cleanup.defer(confirmation.promise);
      }
      const join = original.joinCleanup;
      original.joinCleanup = async () => {
        await join?.();
        cleanup.assertClosed(original);
        joining.resolve();
        await finish.promise;
      };
      const reload = manager.reloadConfig({
        cfg: { plugins: { enabled: false }, mcp: { servers: {} } },
      });
      if (mode === "late confirmation") {
        await expect(reload).rejects.toThrow("could not confirm closure");
        expect(getLiveRuntimeSlotCount(manager)).toBe(1);
        confirmation.resolve(true);
      }
      await withinTest(joining.promise, signal);
      const replacing = manager.getOrCreate(params);
      finish.resolve();
      const replacement = await replacing;
      if (mode === "reload") {
        await reload;
      }
      expect(replacement).not.toBe(original);
      expect(manager.listRuntimeKeys()).toEqual([params.sessionId]);
      expect(getLiveRuntimeSlotCount(manager)).toBe(1);
      await manager.disposeSession(params.sessionId);
      expect(getLiveRuntimeSlotCount(manager)).toBe(0);
    } finally {
      confirmation.resolve(true);
      finish.resolve();
      await manager.disposeAll();
      await scheduler.stop();
    }
  },
);
