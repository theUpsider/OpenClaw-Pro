import { expect, it } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../../packages/gateway-protocol/src/server-capabilities.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";

const item = {
  id: "task_123",
  title: "Remove old code",
  prompt: "Remove the unreachable helper.",
  tldr: "Unused",
  cwd: "/repo",
  sessionKey: "agent:main:current",
  agentId: "main",
  createdAt: 1,
};

function setup(handler: GatewayRequestHandler, scopes = ["operator.admin"], modes = true) {
  const request = createGatewayRequestMock(handler);
  const { pane, state } = createTestChatPane({ client: createTestGatewayClient(request) });
  const hello = gatewayHelloForMethods(
    ["taskSuggestions.list", "taskSuggestions.accept", "taskSuggestions.dismiss"],
    scopes,
  );
  pane.context.gateway.snapshot.hello = {
    ...hello,
    features: {
      ...hello.features,
      capabilities: modes ? [GATEWAY_SERVER_CAPS.TASK_SUGGESTIONS_ACCEPT_MODES] : [],
    },
  };
  pane.tasks.suggestions = [item];
  return { pane, state, request };
}
it.each([
  ["operator.write", true],
  ["operator.read", true],
  ["operator.admin", false],
] as const)("blocks unsupported starts for %s (modes: %s)", async (scope, modes) => {
  const { pane, request } = setup(() => ({}), [scope], modes);
  expect(pane.taskTray()?.canAccept).toBe(false);
  await pane.resolveTask(item, "accept");
  if (scope === "operator.read") {
    await pane.resolveTask(item, "dismiss");
  }
  expect(request).not.toHaveBeenCalled();
});
it("admits one local start and ignores completion in a replacement session", async () => {
  const pending = createDeferred<unknown>();
  const { pane, state, request } = setup(() => pending.promise);
  const first = pane.resolveTask(item, "accept");
  await pane.resolveTask(item, "accept");
  await pane.resolveTask(item, "dismiss");
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("taskSuggestions.accept", {
    taskId: item.id,
    mode: "local",
  });
  state.sessionKey = "agent:main:other";
  expect(pane.taskTray()).toBeUndefined();
  pane.resetTasks();
  pending.resolve({ taskId: item.id, key: "agent:main:new" });
  await first;
  expect(pane.taskTray()).toBeUndefined();
});
it("ignores foreign creations and removes expired suggestions", () => {
  const { pane } = setup(() => ({ suggestions: [] }));
  pane.handleTaskEvent({
    action: "created",
    suggestion: { ...item, id: "foreign", sessionKey: "agent:main:other" },
  });
  expect(pane.tasks.suggestions).toEqual([item]);
  pane.handleTaskEvent({ action: "resolved", resolution: "expired", taskId: item.id });
  expect(pane.tasks.suggestions).toEqual([]);
  expect(pane.tasks.notice).toMatch(/expired/i);
});
it("keeps a failed dismissal actionable and releases the lock", async () => {
  const { pane } = setup((method) => {
    if (method === "taskSuggestions.list") {
      return { suggestions: [item] };
    }
    throw new Error("offline");
  });
  await pane.resolveTask(item, "dismiss");
  expect(pane.tasks.notice).toContain("offline");
  expect(pane.tasks.busy.size).toBe(0);
  expect(pane.tasks.suggestions).toEqual([item]);
});

it("reconciles from the scoped list after reconnect and rejects earlier reads", async () => {
  const pending = createDeferred<unknown>();
  let first = true;
  const { pane, request } = setup(() => {
    if (first) {
      first = false;
      return pending.promise;
    }
    return { suggestions: [item, { ...item, id: "foreign", sessionKey: "agent:main:other" }] };
  });
  pane.presented = true;
  const stale = pane.refreshTasks(true);
  pane.resetTasks();
  await pane.refreshTasks(true);
  expect(request).toHaveBeenLastCalledWith("taskSuggestions.list", {
    sessionKey: item.sessionKey,
    agentId: "main",
  });
  pending.resolve({ suggestions: [] });
  await stale;
  expect(pane.tasks.suggestions).toEqual([item]);
});

it("filters even an unseen resolved ID from a delayed list", async () => {
  const pending = createDeferred<unknown>();
  const { pane } = setup(() => pending.promise);
  pane.presented = true;
  pane.tasks.suggestions = [];
  const read = pane.refreshTasks(true);
  pane.handleTaskEvent({ action: "resolved", taskId: item.id, resolution: "dismissed" });
  pending.resolve({ suggestions: [item] });
  await read;
  expect(pane.tasks.suggestions).toEqual([]);
});

it("keeps a second creation when the first start settles during reconciliation", async () => {
  const pending = createDeferred<unknown>();
  const { pane } = setup((method) =>
    method === "taskSuggestions.list"
      ? pending.promise
      : { taskId: item.id, key: "agent:main:new" },
  );
  pane.presented = true;
  const started = pane.resolveTask(item, "accept");
  const read = pane.refreshTasks(true);
  await started;
  const another = { ...item, id: "next" };
  pending.resolve({ suggestions: [item, another] });
  await read;
  expect(pane.tasks.suggestions).toEqual([another]);
});

it("retires prompts and pending reads when the transport disconnects", async () => {
  const pending = createDeferred<unknown>();
  const { pane } = setup(() => pending.promise);
  pane.presented = true;
  const read = pane.refreshTasks(true);
  pane.applyGatewaySnapshot({
    ...pane.context.gateway.snapshot,
    phase: "reconnecting",
    hello: null,
  });
  pending.resolve({ suggestions: [item] });
  await read;
  expect(pane.tasks.suggestions).toEqual([]);
  expect(pane.taskTray()).toBeUndefined();
});

it.each([undefined, { reason: "sharing", key: item.sessionKey }, { reason: "profile-identity" }])(
  "retires the prompt and pending list on access invalidation: %j",
  async (payload) => {
    const pending = createDeferred<unknown>();
    const { pane } = setup(() => pending.promise);
    pane.presented = true;
    const read = pane.refreshTasks(true);
    pane.presented = false;
    pane.invalidateSessionSharing(payload);
    expect(pane.taskTray()).toBeUndefined();
    pending.resolve({ suggestions: [item] });
    await read;
    expect(pane.taskTray()).toBeUndefined();
  },
);
