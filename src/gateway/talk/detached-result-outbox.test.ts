import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import * as pluginStateStore from "../../plugin-state/plugin-state-store.js";
import {
  createCorePluginStateKeyedStore,
  resetPluginStateStoreForTests,
} from "../../plugin-state/plugin-state-store.js";
import {
  detachedTalkResultKey,
  enqueueDetachedTalkResult,
  startDetachedTalkResultOutbox,
} from "./detached-result-outbox.js";
import { startOhrInboxForTest } from "./detached-result-outbox.test-support.js";

const fetchTimeoutWarnings = vi.hoisted((): unknown[][] => []);

// mock-isolation: Pass the real logger through and record only fetch-timeout warnings.
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "fetch-timeout"
        ? { ...logger, warn: (...args: unknown[]) => fetchTimeoutWarnings.push(args) }
        : logger;
    },
  };
});

const closers: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // Stop retry timers; stored rows stay as a restarted Gateway would find them.
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function startInbox(replies: Array<"drop-ack" | number>) {
  const inbox = await startOhrInboxForTest(replies);
  closers.push(inbox.close);
  return inbox;
}

const storedRow = (key: string) =>
  createCorePluginStateKeyedStore<{ state: string }>({
    ownerId: "core:talk-ohr-inbox",
    namespace: "detached-results",
    retention: "retained",
  }).lookup(key);

function detachedResult(url: string, text = "The report is ready.") {
  return {
    url,
    deviceId: "device-ohr-1",
    sessionKey: "agent:main:main",
    runId: `run-${randomUUID()}`,
    text,
  };
}

function deliveryOwner(url: string, token?: string) {
  return {
    warn: vi.fn<(message: string) => void>(),
    getConfig: () => ({ talk: { ohrInbox: { url, ...(token ? { token } : {}) } } }),
  };
}

it("re-sends one key after a lost acknowledgment and never offers it again, even after a restart", async () => {
  const inbox = await startInbox(["drop-ack", 200]);
  const result = detachedResult(inbox.url);
  const owner = deliveryOwner(inbox.url, "inbox-secret");
  const key = detachedTalkResultKey(result);

  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("recorded");
  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("duplicate");
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }), {
    timeout: 5_000,
  });

  expect(inbox.requests.map((request) => request.headers)).toEqual(
    Array.from({ length: 2 }, () =>
      expect.objectContaining({
        "idempotency-key": key,
        "x-device-id": result.deviceId,
        authorization: "Bearer inbox-secret",
      }),
    ),
  );
  expect([...inbox.stored.values()]).toEqual([
    expect.objectContaining({
      deviceId: result.deviceId,
      sessionKey: result.sessionKey,
      runId: result.runId,
      kind: "result",
      key,
      text: result.text,
    }),
  ]);
  resetPluginStateStoreForTests();
  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("duplicate");
  expect(inbox.requests).toHaveLength(2);
  expect(owner.warn).not.toHaveBeenCalled();
});

it("rejects a failed durable write instead of reporting it as already recorded", async () => {
  const url = "https://inbox.example.test/ohr";
  const result = detachedResult(url);
  const owner = deliveryOwner(url);
  const createStore = pluginStateStore.createCorePluginStateKeyedStore;
  const failWrites = vi
    .spyOn(pluginStateStore, "createCorePluginStateKeyedStore")
    .mockImplementation(<T>(options: Parameters<typeof createStore>[0]) => ({
      ...createStore<T>(options),
      registerIfAbsent: async () => {
        throw new Error("Synthetic state write failure");
      },
    }));
  await expect(enqueueDetachedTalkResult(result, owner)).rejects.toThrow(
    "Synthetic state write failure",
  );
  failWrites.mockRestore();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 200 })),
  );
  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("recorded");
  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("duplicate");
  // Later tests resume every pending row, so this one must finish delivering.
  const key = detachedTalkResultKey(result);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
});

it("ignores an acknowledgment from before a restart so it cannot drop the resumed entry", async () => {
  const replies: Array<(status: number) => void> = [];
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        replies.push((status) => resolve(new Response(null, { status })));
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const result = detachedResult(url);
  const owner = deliveryOwner(url);
  const key = detachedTalkResultKey(result);

  await enqueueDetachedTalkResult(result, owner);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  // Restart while the first attempt is still in flight; the new generation resends the row.
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  resetPluginStateStoreForTests();
  closers.push(startDetachedTalkResultOutbox(owner).stop);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  // The stale attempt's rejection would otherwise delete the pending row.
  replies[0]?.(401);
  await delay(50);
  await expect(storedRow(key)).resolves.toMatchObject({ state: "pending" });
  expect(owner.warn).not.toHaveBeenCalled();

  replies[1]?.(200);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("resumes a pending answer after a Gateway restart", async () => {
  const inbox = await startInbox([]);
  inbox.setDefaultReply(503);
  const result = detachedResult(inbox.url);
  const owner = deliveryOwner(inbox.url);
  const key = detachedTalkResultKey(result);

  await enqueueDetachedTalkResult(result, owner);
  await vi.waitFor(() => expect(inbox.requests).toHaveLength(1));
  // The process stops before its retry; only the stored row survives.
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  resetPluginStateStoreForTests();
  await expect(storedRow(key)).resolves.toMatchObject({ state: "pending" });

  inbox.setDefaultReply(200);
  closers.push(startDetachedTalkResultOutbox(owner).stop);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }), {
    timeout: 5_000,
  });
  expect(inbox.requests.map((request) => request.headers["idempotency-key"])).toEqual([key, key]);
  expect([...inbox.stored.keys()]).toEqual([key]);
});

it("commits accepted answers before stop resolves and resumes the backlog four at a time", async () => {
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const results = Array.from({ length: 10 }, (_, index) => detachedResult(url, `Answer ${index}`));
  const settled: boolean[] = [];
  results.forEach((result, index) => {
    void enqueueDetachedTalkResult(result, owner).then(() => {
      settled[index] = true;
    });
  });
  // Shutdown closes the state database after sidecars stop; accepted writes finish first.
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  expect(settled.filter(Boolean)).toHaveLength(10);
  const keys = results.map(detachedTalkResultKey);
  for (const key of keys) {
    await expect(storedRow(key)).resolves.toMatchObject({ state: "pending" });
  }

  let inFlight = 0;
  let maxInFlight = 0;
  const replies: Array<() => void> = [];
  const fetchMock = vi.fn(async () => {
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    await new Promise<void>((resolve) => {
      replies.push(resolve);
    });
    inFlight -= 1;
    return new Response(null, { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  resetPluginStateStoreForTests();
  closers.push(startDetachedTalkResultOutbox(owner).stop);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
  await delay(50);
  expect(fetchMock).toHaveBeenCalledTimes(4);
  while (fetchMock.mock.calls.length < 10 || replies.length > 0) {
    await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0));
    replies.shift()?.();
  }
  for (const key of keys) {
    await vi.waitFor(async () =>
      expect(await storedRow(key)).toMatchObject({ state: "delivered" }),
    );
  }
  expect(fetchMock).toHaveBeenCalledTimes(10);
  expect(maxInFlight).toBe(4);
});

it("keeps retrying after the fast retries run out instead of settling the entry", async () => {
  const statuses = [503, 503, 503, 503, 503, 503];
  const fetchMock = vi.fn(async () => new Response(null, { status: statuses.shift() ?? 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const result = detachedResult(url);
  const owner = deliveryOwner(url);
  const key = detachedTalkResultKey(result);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  await enqueueDetachedTalkResult(result, owner);
  await vi.advanceTimersByTimeAsync(250 + 2_000 + 10_000 + 60_000 + 300_000);
  expect(fetchMock).toHaveBeenCalledTimes(6);
  expect(owner.warn).toHaveBeenCalledOnce();
  expect(owner.warn.mock.calls[0]?.[0]).toContain("still pending after 5 attempts");
  await expect(storedRow(key)).resolves.toMatchObject({ state: "pending" });

  await vi.advanceTimersByTimeAsync(300_000);
  expect(fetchMock).toHaveBeenCalledTimes(7);
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
});

it("delivers every answer past the former 64-entry cap", async () => {
  const inbox = await startInbox([]);
  const owner = deliveryOwner(inbox.url);
  const results = Array.from({ length: 65 }, (_, index) =>
    detachedResult(inbox.url, `Answer ${index}`),
  );

  await expect(
    Promise.all(results.map((result) => enqueueDetachedTalkResult(result, owner))),
  ).resolves.toEqual(results.map(() => "recorded"));
  await vi.waitFor(() => expect(inbox.stored.size).toBe(65), { timeout: 10_000 });
  expect(owner.warn).not.toHaveBeenCalled();
});

it("drops a rejected entry once without logging the endpoint, token, or answer", async () => {
  const inbox = await startInbox([401]);
  const result = detachedResult(inbox.url, "Private answer text");
  const owner = deliveryOwner(inbox.url, "inbox-secret");

  await enqueueDetachedTalkResult(result, owner);
  await vi.waitFor(() => expect(owner.warn).toHaveBeenCalledOnce());
  await expect(storedRow(detachedTalkResultKey(result))).resolves.toBeUndefined();

  expect(inbox.requests).toHaveLength(1);
  const message = String(owner.warn.mock.calls[0]?.[0]);
  expect(message).toContain(result.runId);
  expect(message).toContain("HTTP 401");
  for (const secret of [inbox.url, "127.0.0.1", "inbox-secret", "Private answer text"]) {
    expect(message).not.toContain(secret);
  }
});

it("times out a stalled inbox without logging its endpoint and retries the same key", async () => {
  const fetchMock = vi.fn(
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("request aborted")), {
          once: true,
        });
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr/talk";
  const result = detachedResult(url);
  const owner = deliveryOwner(url);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  await enqueueDetachedTalkResult(result, owner);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchTimeoutWarnings).toEqual([]);

  await vi.advanceTimersByTimeAsync(250);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const key = detachedTalkResultKey(result);
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (init.headers as Record<string, string>)["idempotency-key"],
    ),
  ).toEqual([key, key]);
  expect(owner.warn).not.toHaveBeenCalled();
});
