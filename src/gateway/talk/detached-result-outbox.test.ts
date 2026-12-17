import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as windowReads from "../../config/sessions/session-history.js";
import * as transcriptReads from "../../config/sessions/session-transcript-events.js";
import * as pluginStateStore from "../../plugin-state/plugin-state-store.js";
import {
  createCorePluginStateKeyedStore,
  resetPluginStateStoreForTests,
} from "../../plugin-state/plugin-state-store.js";
import {
  detachedTalkResultKey,
  enqueueDetachedTalkResult,
  pinDetachedTalkResultIntent,
  readDetachedTalkResultFinals,
  recordDetachedTalkResultIntent,
  releaseDetachedTalkResultIntent,
  startDetachedTalkResultOutbox,
} from "./detached-result-outbox.js";
import {
  resetDetachedTalkResultStateForTest,
  startOhrInboxForTest,
} from "./detached-result-outbox.test-support.js";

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
beforeEach(async () => {
  // The non-isolated worker shares its state database and module state across files.
  await resetDetachedTalkResultStateForTest();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Stop retry timers; tests needing a restart start the outbox again inside their own body.
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  await Promise.all(closers.splice(0).map((close) => close()));
  await resetDetachedTalkResultStateForTest();
});

async function startInbox(replies: Array<"drop-ack" | number>) {
  const inbox = await startOhrInboxForTest(replies);
  closers.push(inbox.close);
  return inbox;
}

const resultStore = () =>
  createCorePluginStateKeyedStore<{ state: string }>({
    ownerId: "core:talk-ohr-inbox",
    namespace: "detached-results",
    retention: "retained",
  });
const storedRow = (key: string) => resultStore().lookup(key);

function detachedResult(url: string, text = "The report is ready.") {
  return {
    url,
    deviceId: "device-ohr-1",
    sessionKey: "agent:main:main",
    runId: `run-${randomUUID()}`,
    text,
  };
}

function runIntent(result: ReturnType<typeof detachedResult>) {
  return {
    url: result.url,
    deviceId: result.deviceId,
    agentId: "main",
    sessionKey: result.sessionKey,
    storePath: "/nonexistent/openclaw-agent.sqlite",
    runId: result.runId,
  };
}

function failStateWrites(write: "register" | "registerIfAbsent") {
  const createStore = pluginStateStore.createCorePluginStateKeyedStore;
  return vi
    .spyOn(pluginStateStore, "createCorePluginStateKeyedStore")
    .mockImplementation(<T>(options: Parameters<typeof createStore>[0]) => ({
      ...createStore<T>(options),
      [write]: async () => {
        throw new Error("Synthetic state write failure");
      },
    }));
}

function deliveryOwner(url: string, token?: string) {
  return {
    warn: vi.fn<(message: string) => void>(),
    getConfig: () => ({ talk: { ohrInbox: { url, ...(token ? { token } : {}) } } }),
  };
}

/** Deliveries start only while the outbox runs, as it does for a started Gateway. */
function startOutbox(owner: Parameters<typeof startDetachedTalkResultOutbox>[0]) {
  closers.push(startDetachedTalkResultOutbox(owner).stop);
}

it("re-sends one key after a lost acknowledgment and never offers it again, even after a restart", async () => {
  const inbox = await startInbox(["drop-ack", 200]);
  const result = detachedResult(inbox.url);
  const owner = deliveryOwner(inbox.url, "inbox-secret");
  const key = detachedTalkResultKey(result);
  startOutbox(owner);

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

it("delivers an answer whose durable write failed from memory instead of reporting a duplicate", async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const result = detachedResult(url);
  const owner = deliveryOwner(url);
  startOutbox(owner);
  const failWrites = failStateWrites("register");
  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("unrecorded");
  await vi.waitFor(() => expect(owner.warn).toHaveBeenCalledTimes(2));
  failWrites.mockRestore();
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(
    (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as object,
  ).toMatchObject({ "idempotency-key": detachedTalkResultKey(result) });
  expect(owner.warn.mock.calls.map(([message]) => message)).toEqual([
    expect.stringContaining("could not record the detached answer"),
    expect.stringContaining("delivered run"),
  ]);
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
  startOutbox(owner);

  await enqueueDetachedTalkResult(result, owner);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  // Restart while the first attempt is still in flight; the new generation resends the row.
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  resetPluginStateStoreForTests();
  closers.push(startDetachedTalkResultOutbox(owner).stop);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  // The stale attempt's rejection would otherwise block the resumed row.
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
  startOutbox(owner);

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

it("stores an answer whose write failed once storage recovers, so a restart delivers it once", async () => {
  const inbox = await startInbox([]);
  inbox.setDefaultReply(503);
  // A hook refused the answer's append and its pins failed: neither history nor intent holds it.
  mockSessionWindows([]);
  const result = detachedResult(inbox.url, "The answer only memory holds");
  const owner = deliveryOwner(inbox.url);
  const key = detachedTalkResultKey(result);
  await recordDetachedTalkResultIntent(runIntent(result));
  startOutbox(owner);

  const writes = failStateWrites("register");
  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("unrecorded");
  await vi.waitFor(() => expect(inbox.requests).toHaveLength(1));
  // Storage writes again while the inbox is still down: the next attempt stores the answer.
  writes.mockRestore();
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "pending" }));
  await vi.waitFor(() => expect(inbox.requests).toHaveLength(2));

  // The process restarts before the next retry; only the stored row survives.
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  resetPluginStateStoreForTests();
  inbox.setDefaultReply(200);
  closers.push(startDetachedTalkResultOutbox(owner).stop);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }), {
    timeout: 5_000,
  });
  await delay(300);
  expect(inbox.requests.map((request) => request.headers["idempotency-key"])).toEqual([
    key,
    key,
    key,
  ]);
  expect([...inbox.stored.values()]).toEqual([expect.objectContaining({ text: result.text })]);
});

it("stores and delivers an answer whose write failed during a stop at the next start in the same process", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  mockSessionWindows([]);
  const url = "https://inbox.example.test/ohr";
  const result = detachedResult(url, "The answer only memory holds");
  const owner = deliveryOwner(url);
  const key = detachedTalkResultKey(result);
  await recordDetachedTalkResultIntent(runIntent(result));
  // The outbox is stopped, as during an in-process restart, and the answer's write fails.
  const writes = failStateWrites("register");
  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("unrecorded");
  writes.mockRestore();

  resetPluginStateStoreForTests();
  startOutbox(owner);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(fetchMock).toHaveBeenCalledOnce();
});

const storedText = async (key: string) =>
  (JSON.parse(((await storedRow(key)) as unknown as { body: string }).body) as { text: string })
    .text;

it.each([503, 403])(
  "stores an answer only memory holds when the outbox stops during its backoff after HTTP %s",
  async (status) => {
    let reply = status;
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: reply }),
    );
    vi.stubGlobal("fetch", fetchMock);
    // A hook refused the answer's append and its pins failed: neither history nor intent holds it.
    mockSessionWindows([]);
    const url = "https://inbox.example.test/ohr";
    const result = detachedResult(url, "The answer only memory holds");
    const owner = deliveryOwner(url);
    const key = detachedTalkResultKey(result);
    await recordDetachedTalkResultIntent(runIntent(result));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    startOutbox(owner);

    const writes = failStateWrites("register");
    await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("unrecorded");
    const posts = () =>
      fetchMock.mock.calls.filter(([, init]) => String(init.body).includes(result.runId));
    await vi.advanceTimersByTimeAsync(0);
    expect(posts()).toHaveLength(1);
    // Storage writes again, but the shutdown begins before the next attempt.
    writes.mockRestore();
    await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
    vi.useRealTimers();

    // A fresh process has only the stored row.
    resetPluginStateStoreForTests();
    await expect(storedRow(key)).resolves.toMatchObject({ state: "pending" });
    await expect(storedText(key)).resolves.toBe(result.text);
    reply = 200;
    startOutbox(owner);
    await vi.waitFor(async () =>
      expect(await storedRow(key)).toMatchObject({ state: "delivered" }),
    );
    expect(posts()).toHaveLength(2);
  },
);

it("stores an answer whose pending write fails while the outbox stop drains", async () => {
  const fetchMock = vi.fn(async () => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  mockSessionWindows([]);
  const url = "https://inbox.example.test/ohr";
  const result = detachedResult(url, "The answer in flight at stop");
  const owner = deliveryOwner(url);
  const key = detachedTalkResultKey(result);
  await recordDetachedTalkResultIntent(runIntent(result));
  let releaseStart!: () => void;
  const started = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  let failRegister!: (error: Error) => void;
  let attempts = 0;
  const createStore = pluginStateStore.createCorePluginStateKeyedStore;
  const writes = vi
    .spyOn(pluginStateStore, "createCorePluginStateKeyedStore")
    .mockImplementation(<T>(options: Parameters<typeof createStore>[0]) => {
      const store = createStore<T>(options);
      return {
        ...store,
        register: async (rowKey: string, value: T) => {
          attempts += 1;
          if (attempts === 1) {
            releaseStart();
            await new Promise<never>((_resolve, reject) => {
              failRegister = reject;
            });
          }
          await store.register(rowKey, value);
        },
      } as unknown as typeof store;
    });
  startOutbox(owner);
  const enqueue = enqueueDetachedTalkResult(result, owner);
  await started;
  const stopping = startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  failRegister(new Error("Synthetic state write failure"));
  await stopping;
  writes.mockRestore();
  await expect(enqueue).resolves.toBe("unrecorded");
  // The failed in-flight write joined memory before the stop flushed it.
  resetPluginStateStoreForTests();
  await expect(storedRow(key)).resolves.toMatchObject({ state: "pending" });
  await expect(storedText(key)).resolves.toBe(result.text);
});

it("stores a steered run's answers memory holds over the shorter row recovery wrote", async () => {
  // Stale attempts from before an in-process restart hold every delivery slot.
  let releaseSlots!: () => void;
  const slotsHeld = new Promise<void>((resolve) => {
    releaseSlots = resolve;
  });
  closers.push(() => releaseSlots());
  let steeredReply = 503;
  const url = "https://inbox.example.test/ohr";
  const steered = detachedResult(url, "Answer A\n\nAnswer B");
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    if ((JSON.parse(String(init.body)) as { runId: string }).runId === steered.runId) {
      return new Response(null, { status: steeredReply });
    }
    await slotsHeld;
    return new Response(null);
  });
  vi.stubGlobal("fetch", fetchMock);
  const owner = deliveryOwner(url);
  const key = detachedTalkResultKey(steered);
  startOutbox(owner);
  for (const index of [1, 2, 3, 4]) {
    await enqueueDetachedTalkResult(detachedResult(url, `Other answer ${index}`), owner);
  }
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
  // The relay read pinned only the first answer; the second one's pin failed.
  await recordDetachedTalkResultIntent(runIntent(steered));
  await pinDetachedTalkResultIntent({ ...steered, text: "Answer A" });

  // Both answers' write fails, also while the outbox stops; storage recovers before it starts.
  const writes = failStateWrites("register");
  await expect(enqueueDetachedTalkResult(steered, owner)).resolves.toBe("unrecorded");
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  writes.mockRestore();
  closers.push(startDetachedTalkResultOutbox(owner).stop);
  // Recovery offers the pinned answer while the steered attempt waits for a slot.
  await vi.waitFor(async () => expect(await storedText(key)).toBe("Answer A"));
  releaseSlots();
  await vi.waitFor(() =>
    expect(fetchMock.mock.calls.some(([, init]) => String(init.body).includes(steered.runId))).toBe(
      true,
    ),
  );
  await expect(storedText(key)).resolves.toBe(steered.text);

  // A fresh process has only the stored row.
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  resetPluginStateStoreForTests();
  steeredReply = 200;
  fetchMock.mockClear();
  closers.push(startDetachedTalkResultOutbox(owner).stop);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  const sent = fetchMock.mock.calls
    .map(([, init]) => JSON.parse(String(init.body)) as { runId: string; text: string })
    .filter((body) => body.runId === steered.runId);
  expect(sent.map((body) => body.text)).toEqual([steered.text]);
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
  startOutbox(owner);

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
  startOutbox(owner);
  const results = Array.from({ length: 65 }, (_, index) =>
    detachedResult(inbox.url, `Answer ${index}`),
  );

  await expect(
    Promise.all(results.map((result) => enqueueDetachedTalkResult(result, owner))),
  ).resolves.toEqual(results.map(() => "recorded"));
  await vi.waitFor(() => expect(inbox.stored.size).toBe(65), { timeout: 10_000 });
  expect(owner.warn).not.toHaveBeenCalled();
});

it.each([
  ["HTTP 401", "https://inbox.example.test/ohr"],
  ["talk.ohrInbox.url changed", "https://other-inbox.example.test/ohr"],
])(
  "keeps a blocked answer (%s) and resumes it once the bound inbox accepts, without logging secrets",
  async (reason, configuredUrl) => {
    const statuses = reason === "HTTP 401" ? [401] : [];
    const fetchMock = vi.fn(
      async (_target: string) => new Response(null, { status: statuses.shift() ?? 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const url = "https://inbox.example.test/ohr";
    const result = detachedResult(url, "Private answer text");
    const key = detachedTalkResultKey(result);
    let inboxUrl = configuredUrl;
    const owner = {
      warn: vi.fn<(message: string) => void>(),
      getConfig: () => ({ talk: { ohrInbox: { url: inboxUrl, token: "inbox-secret" } } }),
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    startOutbox(owner);

    await enqueueDetachedTalkResult(result, owner);
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.warn).toHaveBeenCalledOnce();
    const message = String(owner.warn.mock.calls[0]?.[0]);
    expect(message).toContain(result.runId);
    expect(message).toContain(reason);
    for (const secret of [url, configuredUrl, "inbox-secret", "Private answer text"]) {
      expect(message).not.toContain(secret);
    }
    // Never deleted: the row waits on the slowest retry.
    await expect(storedRow(key)).resolves.toMatchObject({ state: "pending" });
    inboxUrl = url;
    await vi.advanceTimersByTimeAsync(300_000);
    vi.useRealTimers();
    await vi.waitFor(async () =>
      expect(await storedRow(key)).toMatchObject({ state: "delivered" }),
    );
    expect(owner.warn).toHaveBeenCalledOnce();
    // The answer only ever went to the inbox bound at acceptance.
    expect(fetchMock.mock.calls.every(([target]) => target === url)).toBe(true);
  },
);

it("starts no delivery after stop; the next start resumes the recorded answer", async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const result = detachedResult(url);
  const owner = deliveryOwner(url);
  await startDetachedTalkResultOutbox(owner).stop();

  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("recorded");
  await delay(50);
  expect(fetchMock).not.toHaveBeenCalled();
  await expect(storedRow(detachedTalkResultKey(result))).resolves.toMatchObject({
    state: "pending",
  });
  startOutbox(owner);
  await vi.waitFor(async () =>
    expect(await storedRow(detachedTalkResultKey(result))).toMatchObject({ state: "delivered" }),
  );
});

// A finished attempt hands its slot to the next queued one, which resumes a few microtasks later.
// Wherever stop lands in that hand-off, nothing is sent after it.
it.each([0, 1, 2, 3, 4])(
  "sends nothing from a slot handed over around stop (stop after %i microtasks)",
  async (hops) => {
    let stopped: Promise<void> | undefined;
    let sentAfterStop = 0;
    const replies: Array<(status: number) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        sentAfterStop += stopped ? 1 : 0;
        return new Promise<Response>((resolve) => {
          replies.push((status) => resolve(new Response(null, { status })));
        });
      }),
    );
    const url = "https://inbox.example.test/ohr";
    const owner = {
      getConfig: () => ({ talk: { ohrInbox: { url } } }),
      // A blocked attempt warns synchronously, just before it hands its slot over.
      warn: () => {
        let hop = 0;
        const next = () => {
          if (hop++ === hops) {
            stopped = outbox.stop();
          } else {
            queueMicrotask(next);
          }
        };
        next();
      },
    };
    const outbox = startDetachedTalkResultOutbox(owner);
    const results = Array.from({ length: 5 }, (_, index) => detachedResult(url, `Answer ${index}`));
    for (const result of results) {
      await enqueueDetachedTalkResult(result, owner);
    }
    // Four attempts hold every slot; the fifth waits for one.
    await vi.waitFor(() => expect(replies).toHaveLength(4));
    await delay(20);
    expect(replies).toHaveLength(4);
    replies[0]?.(401);
    await vi.waitFor(() => expect(stopped).toBeDefined());
    await stopped;
    for (const reply of replies.slice(1)) {
      reply(200);
    }
    await delay(50);
    expect(sentAfterStop).toBe(0);
    // Every row stays pending for the next start; remove them so later starts do not resume them.
    for (const result of results) {
      const key = detachedTalkResultKey(result);
      await expect(storedRow(key)).resolves.toMatchObject({ state: "pending" });
      await resultStore().delete(key);
    }
  },
);

it("releases only an intent, never an offered answer", async () => {
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const spoken = detachedResult(url);
  const offered = detachedResult(url);
  await recordDetachedTalkResultIntent(runIntent(spoken));
  await recordDetachedTalkResultIntent(runIntent(offered));
  // The outbox is stopped here, so the offered answer stays pending.
  await expect(enqueueDetachedTalkResult(offered, owner)).resolves.toBe("recorded");
  await releaseDetachedTalkResultIntent(spoken);
  await releaseDetachedTalkResultIntent(offered);
  await startDetachedTalkResultOutbox({ getConfig: () => ({}), warn: () => {} }).stop();
  await expect(storedRow(detachedTalkResultKey(spoken))).resolves.toBeUndefined();
  await expect(storedRow(detachedTalkResultKey(offered))).resolves.toMatchObject({
    state: "pending",
  });
  // Deliver it so later tests that resume pending rows do not reach this inbox.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 200 })),
  );
  startOutbox(owner);
  await vi.waitFor(async () =>
    expect(await storedRow(detachedTalkResultKey(offered))).toMatchObject({ state: "delivered" }),
  );
  expect(owner.warn).not.toHaveBeenCalled();
});

it("rejects an intent whose durable write failed, so its run is never admitted", async () => {
  failStateWrites("registerIfAbsent");
  const result = detachedResult("https://inbox.example.test/ohr");
  await expect(recordDetachedTalkResultIntent(runIntent(result))).rejects.toThrow(
    "Synthetic state write failure",
  );
});

const transcriptFinal = (
  runId: string,
  text: string,
  stopReason = "stop",
  committedAtMs?: number,
) => ({
  type: "message",
  ...(committedAtMs === undefined ? {} : { timestamp: new Date(committedAtMs).toISOString() }),
  message: {
    role: "assistant",
    stopReason,
    content: text ? [{ type: "text", text }] : [],
    __openclaw: { runId },
  },
});

type SessionWindow = {
  sessionKey: string;
  sessionId: string;
  /** Window creation time; by default each window was created before the ones listed above it. */
  createdAt?: number;
  events: unknown[];
};

/** Lists the session store's transcript windows, most recently written first. */
function mockWindowListing(windows: SessionWindow[]) {
  return vi.spyOn(windowReads, "listSessionTranscriptInstancesInWorker").mockImplementation(
    async () =>
      windows.map(({ sessionKey, sessionId, createdAt }, index) => ({
        sessionKey,
        sessionId,
        sourceMetadata: { createdAt: createdAt ?? windows.length - index },
      })) as never,
  );
}

/** The session store's transcript windows, most recently written first, and their events. */
function mockSessionWindows(windows: SessionWindow[]) {
  vi.spyOn(transcriptReads, "loadSessionTranscriptEvents").mockImplementation(
    async ({ sessionKey, sessionId }) =>
      (windows.find((window) => window.sessionKey === sessionKey && window.sessionId === sessionId)
        ?.events ?? []) as never,
  );
  return mockWindowListing(windows);
}

it("recovers a final from a successor window after the conversation moved on, and never drops an unanswered intent", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  // Admitted in session-a, the run moved to session-b and committed its final there. The outbox
  // never learned of that move, the answer's own write failed during shutdown, and the
  // conversation then moved on to session-c before the restart.
  const chained = detachedResult(url, "Answer from the successor transcript");
  // No final yet: a resumed run may still commit one.
  const unanswered = detachedResult(url);
  // Recorded by an earlier build, with an admission time older than any consult run lasts.
  const aged = detachedResult(url);
  const listing = mockSessionWindows([
    // The same run ID in another conversation is never this run's answer.
    {
      sessionKey: "agent:main:other",
      sessionId: "session-other",
      events: [transcriptFinal(chained.runId, "FOREIGN")],
    },
    { sessionKey: chained.sessionKey, sessionId: "session-c", events: [] },
    {
      sessionKey: chained.sessionKey,
      sessionId: "session-b",
      events: [transcriptFinal(chained.runId, chained.text)],
    },
    { sessionKey: chained.sessionKey, sessionId: "session-a", events: [] },
  ]);
  for (const result of [chained, unanswered]) {
    await recordDetachedTalkResultIntent(runIntent(result));
  }
  const agedRow = {
    state: "intent",
    ...runIntent(aged),
    sessionIds: ["session-a"],
    atMs: Date.now() - 31 * 24 * 60 * 60_000,
  };
  await resultStore().register(detachedTalkResultKey(aged), agedRow);
  // The outbox is stopped here, as during shutdown, so nothing is sent from memory.
  const writes = failStateWrites("register");
  await expect(enqueueDetachedTalkResult(chained, owner)).resolves.toBe("unrecorded");
  writes.mockRestore();
  owner.warn.mockClear();

  resetPluginStateStoreForTests();
  const outbox = startDetachedTalkResultOutbox(owner);
  closers.push(outbox.stop);
  await vi.waitFor(async () =>
    expect(await storedRow(detachedTalkResultKey(chained))).toMatchObject({ state: "delivered" }),
  );
  await vi.waitFor(() => expect(listing).toHaveBeenCalledTimes(3));
  // Stop waits for the resume, so every intent has been decided.
  await outbox.stop();
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([chained.text]);
  for (const result of [unanswered, aged]) {
    await expect(storedRow(detachedTalkResultKey(result))).resolves.toMatchObject({
      state: "intent",
    });
    // Later starts in this file must not try to recover it.
    await releaseDetachedTalkResultIntent(result);
  }
  expect(owner.warn).not.toHaveBeenCalled();
});

it("recovers an intent an earlier build recorded with a single transcript window after a restart", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const legacy = detachedResult(url, "Answer for an intent from an earlier build");
  const key = detachedTalkResultKey(legacy);
  mockSessionWindows([
    {
      sessionKey: legacy.sessionKey,
      sessionId: "session-a",
      events: [transcriptFinal(legacy.runId, legacy.text)],
    },
  ]);
  // The earlier shape: one `sessionId`, without `sessionIds` or an admission time.
  const legacyRow = { state: "intent", ...runIntent(legacy), sessionId: "session-a" };
  await resultStore().register(key, legacyRow);

  resetPluginStateStoreForTests();
  startOutbox(owner);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([legacy.text]);
  expect(owner.warn).not.toHaveBeenCalled();
});

it("recovers a final cut off at its output limit when it carries text, and keeps a bodyless one", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  // The runner delivers truncated prose, so it is the answer; an empty cut-off is no answer.
  const truncated = detachedResult(url, "The first half of the report");
  const bodyless = detachedResult(url);
  mockSessionWindows([
    {
      sessionKey: truncated.sessionKey,
      sessionId: "session-a",
      events: [
        transcriptFinal(truncated.runId, truncated.text, "length"),
        transcriptFinal(bodyless.runId, "", "length"),
      ],
    },
  ]);
  for (const result of [truncated, bodyless]) {
    await recordDetachedTalkResultIntent(runIntent(result));
  }

  resetPluginStateStoreForTests();
  const outbox = startDetachedTalkResultOutbox(owner);
  closers.push(outbox.stop);
  await vi.waitFor(async () =>
    expect(await storedRow(detachedTalkResultKey(truncated))).toMatchObject({
      state: "delivered",
    }),
  );
  await outbox.stop();
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([truncated.text]);
  await expect(storedRow(detachedTalkResultKey(bodyless))).resolves.toMatchObject({
    state: "intent",
  });
  // Later starts in this file must not try to recover it.
  await releaseDetachedTalkResultIntent(bodyless);
});

it("recovers every answer of a steered run as one entry", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const steered = detachedResult(url, "The second answer");
  const key = detachedTalkResultKey(steered);
  mockSessionWindows([
    {
      sessionKey: steered.sessionKey,
      sessionId: "session-a",
      events: [
        transcriptFinal(steered.runId, "The first answer"),
        transcriptFinal(steered.runId, steered.text),
        // A detaching close appends a copy of an answer the provider never confirmed.
        transcriptFinal(steered.runId, steered.text),
      ],
    },
  ]);
  await recordDetachedTalkResultIntent(runIntent(steered));

  resetPluginStateStoreForTests();
  startOutbox(owner);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([`The first answer\n\n${steered.text}`]);
});

it("recovers a steered run's answers in order across transcript windows", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const steered = detachedResult(url, "The second answer");
  const key = detachedTalkResultKey(steered);
  mockSessionWindows([
    {
      sessionKey: steered.sessionKey,
      sessionId: "session-b",
      events: [transcriptFinal(steered.runId, steered.text)],
    },
    {
      sessionKey: steered.sessionKey,
      sessionId: "session-a",
      events: [transcriptFinal(steered.runId, "The first answer")],
    },
  ]);
  await recordDetachedTalkResultIntent(runIntent(steered));

  resetPluginStateStoreForTests();
  startOutbox(owner);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([`The first answer\n\n${steered.text}`]);
});

it("recovers only the answers a cancellation pinned, never a final the aborted run commits later", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const cancelled = detachedResult(url, "The answer saved before the cancellation");
  const key = detachedTalkResultKey(cancelled);
  await recordDetachedTalkResultIntent(runIntent(cancelled));
  // The relay stays open after the cancellation found the saved answer.
  await pinDetachedTalkResultIntent(cancelled);
  // The aborted run still commits a final, then the Gateway restarts before the relay closes.
  const listing = mockSessionWindows([
    {
      sessionKey: cancelled.sessionKey,
      sessionId: "session-a",
      events: [
        transcriptFinal(cancelled.runId, cancelled.text),
        transcriptFinal(cancelled.runId, "CANCELLED ROUND"),
      ],
    },
  ]);

  resetPluginStateStoreForTests();
  startOutbox(owner);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([cancelled.text]);
  expect(listing).not.toHaveBeenCalled();
});

it("reads a cancelled run's finals only before its abort's millisecond and keeps one without a commit time", async () => {
  const cancelled = detachedResult("https://inbox.example.test/ohr");
  const abortedAtMs = 2_000;
  mockSessionWindows([
    {
      sessionKey: cancelled.sessionKey,
      sessionId: "session-a",
      events: [
        transcriptFinal(cancelled.runId, "Saved before the abort", "stop", 1_000),
        // The append samples its commit time before the insert, so a final committed after the
        // abort can carry its millisecond; one saved before the abort was staged before it.
        transcriptFinal(cancelled.runId, "CANCELLED IN THE ABORT'S MS", "stop", abortedAtMs),
        transcriptFinal(cancelled.runId, "Saved without a commit time"),
        // Committed while the cancellation still read the windows.
        transcriptFinal(cancelled.runId, "CANCELLED ROUND", "stop", abortedAtMs + 1),
      ],
    },
  ]);

  await expect(readDetachedTalkResultFinals(runIntent(cancelled), abortedAtMs)).resolves.toEqual([
    "Saved before the abort",
    "Saved without a commit time",
  ]);
});

it("recovers an unreadable cancelled run's staged answers and history only up to its pinned abort", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const cancelled = detachedResult(url, "The staged answer");
  const key = detachedTalkResultKey(cancelled);
  const abortedAtMs = 2_000;
  await recordDetachedTalkResultIntent(runIntent(cancelled));
  // The cancellation could not read the history: its own append of the staged answer failed.
  // Every answer the run prepared is staged, also the one it saved before the abort.
  await pinDetachedTalkResultIntent({
    ...cancelled,
    text: undefined,
    staged: ["Saved before the abort", cancelled.text],
    abortedAtMs,
  });
  // The aborted run commits finals after the abort, one in its millisecond; then a restart.
  mockSessionWindows([
    {
      sessionKey: cancelled.sessionKey,
      sessionId: "session-a",
      events: [
        transcriptFinal(cancelled.runId, "Saved before the abort", "stop", 1_000),
        transcriptFinal(cancelled.runId, "CANCELLED IN THE ABORT'S MS", "stop", abortedAtMs),
        transcriptFinal(cancelled.runId, "CANCELLED ROUND", "stop", abortedAtMs + 1),
      ],
    },
  ]);

  resetPluginStateStoreForTests();
  startOutbox(owner);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([`Saved before the abort\n\n${cancelled.text}`]);
});

// Windows are listed by their latest write, then by session ID, so the older window can come first.
it.each([
  ["a detaching close later copies the second answer into the older window", true],
  ["both windows were last written in the same millisecond", false],
])("recovers a steered run's answers in commit order when %s", async (_case, copied) => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const steered = detachedResult(url, "The second answer");
  const key = detachedTalkResultKey(steered);
  mockSessionWindows([
    {
      sessionKey: steered.sessionKey,
      sessionId: "session-a",
      createdAt: 500,
      events: [
        transcriptFinal(steered.runId, "The first answer", "stop", 1_000),
        ...(copied ? [transcriptFinal(steered.runId, steered.text, "stop", 3_000)] : []),
      ],
    },
    {
      sessionKey: steered.sessionKey,
      sessionId: "session-b",
      createdAt: 1_500,
      events: [transcriptFinal(steered.runId, steered.text, "stop", 2_000)],
    },
  ]);
  await recordDetachedTalkResultIntent(runIntent(steered));

  resetPluginStateStoreForTests();
  startOutbox(owner);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([`The first answer\n\n${steered.text}`]);
});

it("orders a steered run's answers saved in the same millisecond by window creation", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const steered = detachedResult(url, "The second answer");
  const key = detachedTalkResultKey(steered);
  // session-b succeeded session-a; each holds one answer, saved in the same millisecond. A later
  // write into session-a lists it first.
  mockSessionWindows([
    {
      sessionKey: steered.sessionKey,
      sessionId: "session-a",
      createdAt: 1_000,
      events: [
        transcriptFinal(steered.runId, "The first answer", "stop", 2_000),
        {
          type: "message",
          timestamp: new Date(3_000).toISOString(),
          message: { role: "user", content: [{ type: "text", text: "Anything else?" }] },
        },
      ],
    },
    {
      sessionKey: steered.sessionKey,
      sessionId: "session-b",
      createdAt: 1_500,
      events: [transcriptFinal(steered.runId, steered.text, "stop", 2_000)],
    },
  ]);
  await recordDetachedTalkResultIntent(runIntent(steered));

  resetPluginStateStoreForTests();
  startOutbox(owner);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([`The first answer\n\n${steered.text}`]);
});

it("keeps the intent while any window is unreadable and recovers every answer once all read", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const owner = deliveryOwner(url);
  const steered = detachedResult(url, "The second answer");
  const key = detachedTalkResultKey(steered);
  // The steered run answered in session-a, then again in session-c, which cannot be read yet.
  const windows = [
    { sessionKey: steered.sessionKey, sessionId: "session-d", events: [] },
    {
      sessionKey: steered.sessionKey,
      sessionId: "session-c",
      events: [transcriptFinal(steered.runId, steered.text)],
    },
    { sessionKey: steered.sessionKey, sessionId: "session-b", events: [] },
    {
      sessionKey: steered.sessionKey,
      sessionId: "session-a",
      events: [transcriptFinal(steered.runId, "The first answer")],
    },
  ];
  let unreadable: string | undefined = "session-c";
  const loads = vi
    .spyOn(transcriptReads, "loadSessionTranscriptEvents")
    .mockImplementation(async ({ sessionKey, sessionId }) => {
      if (sessionId === unreadable) {
        throw new Error("corrupt archived transcript");
      }
      return (windows.find(
        (window) => window.sessionKey === sessionKey && window.sessionId === sessionId,
      )?.events ?? []) as never;
    });
  mockWindowListing(windows);
  await recordDetachedTalkResultIntent(runIntent(steered));

  resetPluginStateStoreForTests();
  const outbox = startDetachedTalkResultOutbox(owner);
  closers.push(outbox.stop);
  // Stop waits for the resume, so the intent has been decided.
  await vi.waitFor(() => expect(owner.warn).toHaveBeenCalledOnce());
  await outbox.stop();
  // The scan reads past the broken window, but the first answer alone is never offered.
  expect(loads.mock.calls.map(([{ sessionId }]) => sessionId)).toEqual([
    "session-d",
    "session-c",
    "session-b",
    "session-a",
  ]);
  expect(fetchMock).not.toHaveBeenCalled();
  await expect(storedRow(key)).resolves.toMatchObject({ state: "intent" });

  unreadable = undefined;
  resetPluginStateStoreForTests();
  startOutbox(owner);
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(
    fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
    ),
  ).toEqual([`The first answer\n\n${steered.text}`]);
});

it("resumes stored answers on a start with the inbox unset and delivers once it is back", async () => {
  const fetchMock = vi.fn(async () => new Response(null));
  vi.stubGlobal("fetch", fetchMock);
  const url = "https://inbox.example.test/ohr";
  const result = detachedResult(url);
  const key = detachedTalkResultKey(result);
  const inbox: { url?: string } = {};
  const owner = {
    warn: vi.fn<(message: string) => void>(),
    getConfig: () => (inbox.url ? { talk: { ohrInbox: { url: inbox.url } } } : {}),
  };
  // Recorded before a restart; the Gateway then starts without an inbox configured.
  await expect(enqueueDetachedTalkResult(result, owner)).resolves.toBe("recorded");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  startOutbox(owner);
  await vi.waitFor(() =>
    expect(owner.warn).toHaveBeenCalledWith(
      expect.stringContaining(`run ${result.runId} is blocked (talk.ohrInbox.url is unset)`),
    ),
  );
  expect(fetchMock).not.toHaveBeenCalled();
  await expect(storedRow(key)).resolves.toMatchObject({ state: "pending" });

  inbox.url = url;
  await vi.advanceTimersByTimeAsync(300_000);
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await storedRow(key)).toMatchObject({ state: "delivered" }));
  expect(fetchMock).toHaveBeenCalledOnce();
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
  startOutbox(owner);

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
  // Let the second stalled request time out and settle before the test ends, so no delivery
  // slot stays occupied for the next test in the shared worker.
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
});
