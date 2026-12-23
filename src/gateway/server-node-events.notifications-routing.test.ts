import "./server-node-events.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { findExternalContentFrames } from "../security/external-content.js";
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

function expectPostedNotification(nodeId: string, sessionKey: string) {
  expect(enqueue).toHaveBeenCalledOnce();
  const [text, options] = expectDefined(enqueue.mock.calls[0], "queued notification");
  const frames = findExternalContentFrames(text);
  expect(frames).toHaveLength(1);
  const frame = expectDefined(frames[0], "device notification");
  expect(text.slice(0, frame.start)).toBe(`Notification posted (node=${nodeId}):\n`);
  expect(text.slice(frame.start, frame.bodyStart)).toContain("Source: Device notification");
  expect(text.slice(frame.bodyStart, frame.bodyEnd)).toBe('key="notif"\n');
  expect(frame.end).toBe(text.length);
  expect(options).toMatchObject({ sessionKey });
  expect(handoff).toHaveBeenCalledWith(
    text,
    expect.objectContaining({ source: "device", agentId: "ops", sessionKey }),
  );
}

describe("node notification routing", () => {
  it("routes a targetless notification to the node's own session by default", async () => {
    const { notify } = nodeFixture("node-42");
    await notify();

    expectPostedNotification("node-42", "agent:ops:node-node-42");
  });

  it("restores main-session routing when gateway.nodes.notifications.routeTarget is main-session", async () => {
    const config = {
      session: { mainKey: "main" },
      gateway: { nodes: { notifications: { routeTarget: "main-session" } } },
    } satisfies OpenClawConfig;
    runtimeMocks.getRuntimeConfig.mockReturnValueOnce(config);
    const { notify } = nodeFixture("node-7");
    await notify();

    expectPostedNotification("node-7", "agent:ops:main");
  });
});
