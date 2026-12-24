import "./server-node-events.test-support.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import type { NodeEvent, NodeEventContext } from "./server-node-events-types.js";
import { handleNodeEvent } from "./server-node-events.js";

const {
  buildSessionLookup,
  buildNodeEventContext: buildCtx,
  runtimeMocks,
} = await import("./server-node-events.test-support.js");
const {
  enqueueSystemEventEntry: enqueue,
  enqueueSessionEventForHost: handoff,
  loadSessionEntry: lookupSession,
} = runtimeMocks;

function nodeEvent(event: string, payload: unknown): NodeEvent {
  return { event, payloadJSON: JSON.stringify(payload) };
}

function nodeFixture(nodeId = "node", overrides: Partial<NodeEventContext> = {}) {
  return {
    notify: (payload: Record<string, unknown> = {}) =>
      handleNodeEvent(
        buildCtx(overrides),
        nodeId,
        nodeEvent("notifications.changed", { change: "posted", key: "notif", ...payload }),
      ),
  };
}

beforeEach(() => {
  resetGatewayWorkAdmission();
  enqueue.mockReset().mockImplementation((text: string) => ({ id: "node-event", text }));
  handoff.mockClear();
  lookupSession
    .mockClear()
    .mockImplementation((sessionKey: string) => buildSessionLookup(sessionKey));
});

afterEach(resetGatewayWorkAdmission);

describe("node notification routing", () => {
  it("routes a targetless notification to the node's own session by default", async () => {
    const { notify } = nodeFixture("node-42");
    await notify();

    expect(enqueue).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Notification posted \(node=node-42\):\n[\s\S]*<<<EXTERNAL_UNTRUSTED_CONTENT id="([0-9a-f]+)">>>\nSource: Device notification\n---\nkey="notif"\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>$/,
      ),
      expect.objectContaining({
        sessionKey: "agent:ops:node-node-42",
        dedupeText: 'Notification posted (node=node-42): key="notif"',
      }),
    );
    expect(handoff).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        source: "device",
        agentId: "ops",
        sessionKey: "agent:ops:node-node-42",
      }),
    );
  });

  it("restores main-session routing when gateway.nodes.notifications.routeTarget is main-session", async () => {
    runtimeMocks.getRuntimeConfig.mockReturnValueOnce({
      session: { mainKey: "main" },
      gateway: { nodes: { notifications: { routeTarget: "main-session" } } },
    });
    const { notify } = nodeFixture("node-7");
    await notify();

    expect(enqueue).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Notification posted \(node=node-7\):\n[\s\S]*<<<EXTERNAL_UNTRUSTED_CONTENT id="([0-9a-f]+)">>>\nSource: Device notification\n---\nkey="notif"\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>$/,
      ),
      expect.objectContaining({
        sessionKey: "agent:ops:main",
        dedupeText: 'Notification posted (node=node-7): key="notif"',
      }),
    );
    expect(handoff).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ agentId: "ops", sessionKey: "agent:ops:main" }),
    );
  });
});
