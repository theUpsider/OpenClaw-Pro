// @vitest-environment node
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createAtlas, observeAtlas, type AtlasScope, type Snapshot } from "./atlas-owner.ts";

function observeTestGateway() {
  const client = createTestGatewayClient(async () => ({
    sessions: [{ key: "agent:lab:dashboard:study", label: "Study", sessionId: "same" }],
  }));
  const { gateway, publish, publishEvent } = createApplicationGateway();
  const connect = (recoveryScope?: string) => {
    const hello = gatewayHelloForMethods(["sessions.list"], ["operator.read"]);
    publish(
      createApplicationGatewaySnapshot({
        phase: "connected",
        client,
        hello: { ...hello, auth: { ...hello.auth, recoveryScope } },
        selfUser: { id: "synthetic", name: "Sample" },
      }),
    );
  };
  connect("one");
  const agentSelection = createAgentSelectionCapability(gateway, {
    state: { agentsList: null },
    subscribe: () => () => {},
  });
  let current: AtlasScope | null = null;
  const unsubscribe = observeAtlas({ basePath: "", gateway, agentSelection }, (next) => {
    current = next;
  });
  onTestFinished(() => {
    unsubscribe();
    agentSelection.dispose();
  });
  function scope() {
    if (!current) {
      throw new Error("Missing connected scope");
    }
    return current;
  }
  return { connect, scope, publishEvent };
}

it("retires in-flight list and study reads synchronously on keyed and broad sharing changes", async () => {
  const { scope, publishEvent } = observeTestGateway();
  for (const key of [{ sessionKey: "agent:lab:dashboard:study" }, {}]) {
    const previous = scope();
    const deferred = createDeferred<unknown>();
    const signals: AbortSignal[] = [];
    const snapshots: Snapshot[] = [];
    const owner = createAtlas(
      {
        ...previous,
        request: (_, __, signal) => {
          signals.push(signal);
          return deferred.promise;
        },
      },
      (value) => snapshots.push(value),
    );
    const list = owner.load("sessions");
    const study = owner.searchStudy("SMS");
    const before = snapshots.length;
    publishEvent({
      type: "event",
      event: "sessions.changed",
      payload: { ...key, reason: "sharing" },
    });
    expect(scope()).not.toBe(previous);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    deferred.resolve({ sessions: [{ key: "agent:lab:dashboard:study", label: "SMS late" }] });
    await Promise.all([list, study]);
    owner.confirm();
    expect(snapshots).toHaveLength(before);
    owner.stop();
  }
});

it("isolates local resume, bindings and checkpoints from legacy and distinct recovery scopes", async () => {
  const storage = createStorageMock();
  vi.stubGlobal("localStorage", storage);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const get = storage.getItem.bind(storage);
  storage.getItem = (key) =>
    key.startsWith("openclaw.atlas.v1.")
      ? JSON.stringify({ bindings: {}, baseline: { time: 1, items: {} } })
      : get(key);
  const { scope, connect } = observeTestGateway();
  async function load() {
    const snapshots: Snapshot[] = [];
    const owner = createAtlas(scope(), (value) => snapshots.push(value));
    await owner.start();
    await owner.load("sessions");
    const snapshot = snapshots.at(-1);
    const row = snapshot?.feeds.sessions?.entries[0];
    if (!row || !snapshot) {
      throw new Error("Missing test thread");
    }
    return { owner, snapshot, row };
  }
  const first = await load();
  expect(first.snapshot.local).toBe(true);
  expect(first.snapshot.saved).toEqual({ bindings: {} });
  first.owner.remember(first.row.token);
  first.owner.assign(first.row.token, "work");
  first.owner.confirm();
  first.owner.stop();
  connect("two");
  const second = await load();
  expect(second.snapshot.saved).toEqual({ bindings: {} });
  second.owner.stop();
  connect();
  const transient = await load();
  expect(transient.snapshot.local).toBe(false);
  expect(transient.snapshot.saved).toEqual({ bindings: {} });
  transient.owner.stop();
  connect("one");
  const same = await load();
  expect(same.snapshot.saved.last).toBe(same.row.token);
  expect(same.snapshot.saved.bindings[same.row.token]).toBe("work");
  expect(same.snapshot.saved.baseline?.items[same.row.token]).toBe(same.row.fingerprint);
  same.owner.stop();
});

it("forgets a persisted checkpoint even after a storage write fails", async () => {
  const storage = createStorageMock();
  vi.stubGlobal("localStorage", storage);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { scope } = observeTestGateway();
  const snapshots: Snapshot[] = [];
  const owner = createAtlas(scope(), (value) => snapshots.push(value));
  await owner.start();
  owner.confirm();
  expect(storage.length).toBe(1);
  const write = vi.spyOn(storage, "setItem").mockImplementation(() => {
    throw new Error("Quota exceeded");
  });
  owner.confirm();
  expect(snapshots.at(-1)?.local).toBe(false);
  owner.confirm();
  expect(write).toHaveBeenCalledTimes(1);
  owner.forget();
  owner.stop();
  expect(storage.length).toBe(0);
});
