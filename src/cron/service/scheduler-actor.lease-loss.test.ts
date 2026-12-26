import { BroadcastChannel } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import {
  createDueIsolatedJob,
  noopLogger,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { createCronServiceWithStateForTest } from "../service.test-harness.js";
import { saveCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { waitForCronRunQueue } from "./run-queue.js";
import { refreshCronScheduler } from "./scheduler-actor.js";
import type { CronServiceDeps } from "./state.js";

// Route scheduler leases through the real owner while capturing the owner's
// native-loss callback, the same signal a terminated shared-state worker sends.
const leases = vi.hoisted(() => ({
  nativeLoss: [] as Array<() => void>,
  retire: [] as Array<() => Promise<void>>,
  current: [] as Array<{
    retire: () => Promise<void>;
    release: () => Promise<void>;
  }>,
  failAcquire: false,
}));
vi.mock("../../state/openclaw-state-worker-store.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../state/openclaw-state-worker-store.js")>();
  const { retainOpenClawStateWorkerLease } =
    await import("../../state/openclaw-state-worker-lease.js");
  const { getOpenClawStateWorkerOwner } =
    await import("../../state/openclaw-state-worker-owner.js");
  return {
    ...actual,
    createOpenClawStateWorkerLease: (
      ...[context, finalize, onNativeLost]: Parameters<typeof actual.createOpenClawStateWorkerLease>
    ) => {
      if (leases.failAcquire) {
        throw new Error("injected lease acquisition failure");
      }
      const lease = retainOpenClawStateWorkerLease(
        context,
        {
          open: (captured) => getOpenClawStateWorkerOwner().open(captured),
          retainOperation: (store, lost) => {
            if (lost) {
              leases.nativeLoss.push(lost);
            }
            return getOpenClawStateWorkerOwner().retainOperation(store, lost);
          },
        },
        finalize,
        onNativeLost,
      );
      leases.retire.push(() => lease.retire());
      leases.current.push(lease);
      return lease;
    },
  };
});

const fixtures = setupCronRegressionFixtures({ prefix: "cron-lease-loss-" });

async function startScheduler() {
  leases.nativeLoss.length = 0;
  leases.retire.length = 0;
  leases.current.length = 0;
  leases.failAcquire = false;
  const { storePath } = fixtures.makeStorePath();
  const now = Date.now();
  const jobs = [
    createDueIsolatedJob({ id: "upcoming", nowMs: now, nextRunAtMs: now + 12_000 }),
    createDueIsolatedJob({ id: "later", nowMs: now, nextRunAtMs: now + 120_000 }),
  ];
  for (const job of jobs) {
    job.sessionTarget = "main";
    job.payload = { kind: "systemEvent", text: job.id };
  }
  await saveCronStore(storePath, { version: 1, jobs });
  const channels: BroadcastChannel[] = [];
  vi.spyOn(BroadcastChannel.prototype, "addEventListener").mockImplementation(function (
    this: BroadcastChannel,
    type,
    listener,
    options,
  ) {
    if (type === "message" && this.name.startsWith("openclaw.cron.")) {
      channels.push(this);
    }
    EventTarget.prototype.addEventListener.call(this, type, listener, options);
  });
  const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(async () => ({
    status: "ok" as const,
  }));
  const log = { ...noopLogger, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const clock = createGatewaySchedulerClock(now);
  const scheduler = createTestGatewayScheduler(clock.clock);
  const { cron, state } = createCronServiceWithStateForTest({
    scheduler,
    nowMs: clock.clock.now,
    storePath,
    cronEnabled: true,
    log,
    enqueueSystemEvent: vi.fn(),
    runSessionEvent,
    runIsolatedAgentJob: vi.fn(),
  });
  await cron.start();
  expect(leases.nativeLoss).toHaveLength(1);
  expect(channels).toHaveLength(1);
  const enqueued = () => runSessionEvent.mock.calls.map(([request]) => request.text);
  /** Terminate the worker-side actor like an OOM'd worker, then signal the lease. */
  const loseWorker = async (mode: "native" | "closed" = "closed") => {
    const lost = channels.at(-1)!;
    await executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
      type: "cron.schedulerStop",
      input: { storeKey: cronStoreKey(storePath), channelName: lost.name },
    });
    if (mode === "native") {
      leases.nativeLoss.at(-1)!();
    } else {
      await leases.retire.at(-1)!();
      lost.dispatchEvent(new MessageEvent("message"));
    }
  };
  return { cron, state, clock, scheduler, log, channels, enqueued, loseWorker };
}

it.each(["native", "closed"] as const)(
  "recovers the scheduler after %s lease loss",
  async (mode) => {
    const { cron, state, clock, scheduler, log, channels, enqueued, loseWorker } =
      await startScheduler();
    try {
      expect(enqueued()).toEqual([]);
      clock.setTime(clock.clock.now() + 15_000);
      await loseWorker(mode);
      if (mode === "native") {
        await state.schedulerDrain;
        expect(log.info).toHaveBeenCalledWith(
          {},
          "cron: scheduler reconnected after native worker loss",
        );
      } else {
        await vi.waitFor(() => expect(scheduler.nextWakeAtMs).not.toBeNull());
        await clock.advanceBy(1_000);
        await vi.waitFor(() =>
          expect(log.info).toHaveBeenCalledWith({ attempt: 1 }, "cron: scheduler re-armed"),
        );
        expect(log.warn).toHaveBeenCalledWith({}, "cron: scheduler worker lease lost; re-arming");
      }
      await waitForCronRunQueue(state);
      expect(enqueued()).toEqual(["upcoming"]);
      expect(state.schedulerStarted).toBe(true);
      expect(channels).toHaveLength(2);
      // The replacement worker actor wakes the new channel and ticks normally.
      clock.setTime(clock.clock.now() + 120_000);
      channels.at(-1)!.dispatchEvent(new MessageEvent("message"));
      await vi.waitFor(() => expect(enqueued()).toEqual(["upcoming", "later"]));
      expect(log.error).not.toHaveBeenCalled();
    } finally {
      cron.stop();
      await state.schedulerDrain;
      await scheduler.stop();
    }
  },
);

it("keeps native-loss recovery when a deferred refresh hits the retired lease", async () => {
  const { cron, state, clock, scheduler, log, channels, enqueued } = await startScheduler();
  let releaseRetire = () => {};
  const previousOp = state.op;
  try {
    clock.setTime(clock.clock.now() + 15_000);
    const lost = channels.at(-1)!;
    await executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
      type: "cron.schedulerStop",
      input: { storeKey: cronStoreKey(state.deps.storePath), channelName: lost.name },
    });
    const lease = leases.current.at(-1)!;
    const retire = lease.retire.bind(lease);
    let retireStarted!: () => void;
    const retireEntered = new Promise<void>((resolve) => {
      retireStarted = resolve;
    });
    const retireHeld = new Promise<void>((resolve) => {
      releaseRetire = resolve;
    });
    lease.retire = async () => {
      retireStarted();
      await retireHeld;
      return retire();
    };
    const operationGate = Promise.withResolvers<void>();
    state.op = operationGate.promise;
    refreshCronScheduler(state);
    leases.nativeLoss.at(-1)!();
    operationGate.resolve();
    await retireEntered;
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.stringContaining("lease is closed") }),
        "cron: worker refresh delayed",
      ),
    );
    releaseRetire();
    await state.schedulerDrain;
    expect(log.info).toHaveBeenCalledWith(
      {},
      "cron: scheduler reconnected after native worker loss",
    );
    expect(log.warn).not.toHaveBeenCalledWith({}, "cron: scheduler worker lease lost; re-arming");
    await waitForCronRunQueue(state);
    expect(enqueued()).toEqual(["upcoming"]);
  } finally {
    releaseRetire();
    state.op = previousOp;
    cron.stop();
    await state.schedulerDrain;
    await scheduler.stop();
  }
});

it("gives up loudly after bounded re-arm attempts", async () => {
  const { cron, state, clock, scheduler, log, loseWorker } = await startScheduler();
  try {
    leases.failAcquire = true;
    await loseWorker();
    await vi.waitFor(
      async () => {
        await clock.advanceBy(60_000);
        expect(log.error).toHaveBeenCalledTimes(1);
      },
      { timeout: 5_000 },
    );
    const attempts = () =>
      log.warn.mock.calls.filter(
        ([, message]) => message === "cron: scheduler re-arm attempt failed",
      );
    expect(attempts()).toHaveLength(5);
    expect(log.error).toHaveBeenCalledWith(
      { attempts: 5 },
      "cron: scheduler could not re-arm after losing its worker lease; restart the gateway",
    );
    expect(scheduler.nextWakeAtMs).toBeNull();
  } finally {
    cron.stop();
    await state.schedulerDrain;
    await scheduler.stop();
  }
});

it("does not re-arm a scheduler stopped during backoff", async () => {
  const { cron, state, clock, scheduler, log, loseWorker } = await startScheduler();
  try {
    await loseWorker();
    await vi.waitFor(() => expect(scheduler.nextWakeAtMs).not.toBeNull());
    cron.stop();
    await state.schedulerDrain;
    await clock.advanceBy(700_000);
    expect(log.info).not.toHaveBeenCalledWith({ attempt: 1 }, "cron: scheduler re-armed");
    expect(state.schedulerStarted).toBe(false);
  } finally {
    cron.stop();
    await state.schedulerDrain;
    await scheduler.stop();
  }
});
