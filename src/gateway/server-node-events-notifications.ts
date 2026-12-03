import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { resolveSystemMainSessionTarget } from "../config/sessions/main-session.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withSystemEventOwner } from "../infra/system-event-ownership.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueSystemEventEntry,
} from "../infra/system-events.js";
import { resolveAgentHarnessSessionContextError } from "../sessions/agent-harness-session-key.js";
import {
  captureNodeEventConfig,
  compactNodeEventText,
  isNodeEventConnectionCurrent,
  pairingChangedResult,
  parseNodeEventPayload,
  type NodeEventSessionSource,
} from "./server-node-event-source.js";
import type {
  NodeEvent,
  NodeEventContext,
  NodeEventHandlerOptions,
  NodeEventHandleResult,
} from "./server-node-events-types.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

const MAX_NOTIFICATION_EVENT_TEXT_CHARS = 120;

/**
 * Delivery target for node notifications that carry no `sessionKey`.
 * `node-session` (default) keeps device noise out of the ambient main session by
 * routing to the node's own session; `main-session` restores the legacy behavior.
 */
type NodeNotificationRouteTarget = "node-session" | "main-session";

function resolveNodeNotificationRouteTarget(cfg: OpenClawConfig): NodeNotificationRouteTarget {
  return normalizeLowercaseStringOrEmpty(cfg.gateway?.nodes?.notifications?.routeTarget) ===
    "main-session"
    ? "main-session"
    : "node-session";
}

/**
 * Targetless node notifications used to land in the ambient main session. Route
 * them to the node's own session (`agent:<agent>:node-<nodeId>`) instead, so a
 * paired device's notifications no longer interrupt the main chat. The owning
 * agent stays the ambient owner that would have received the main-session event.
 */
function resolveTargetlessNodeNotificationTarget(
  cfg: OpenClawConfig,
  nodeId: string,
): { sessionKey: string; agentId: string } {
  const owner = resolveSystemMainSessionTarget(cfg);
  if (resolveNodeNotificationRouteTarget(cfg) === "main-session") {
    return owner;
  }
  return { sessionKey: `agent:${owner.agentId}:node-${nodeId}`, agentId: owner.agentId };
}

export async function handleNodeNotificationEvent(
  ctx: NodeEventContext,
  nodeId: string,
  evt: NodeEvent,
  opts?: NodeEventHandlerOptions,
  source?: NodeEventSessionSource,
): Promise<NodeEventHandleResult | undefined> {
  const obj = parseNodeEventPayload(evt.payloadJSON);
  if (!obj) {
    return undefined;
  }
  const change = normalizeLowercaseStringOrEmpty(obj.change);
  if (change !== "posted" && change !== "removed") {
    return undefined;
  }
  const key = normalizeOptionalString(obj.key);
  if (!key) {
    return undefined;
  }
  const requestedSessionKey = normalizeOptionalString(obj.sessionKey);
  const config = captureNodeEventConfig();
  let target: { sessionKey: string; agentId?: string };
  try {
    target = requestedSessionKey
      ? { sessionKey: requestedSessionKey }
      : resolveTargetlessNodeNotificationTarget(config.cfg, nodeId);
  } catch (error) {
    ctx.logGateway.warn(
      `notification event not delivered node=${nodeId}: ${formatErrorMessage(error)}`,
    );
    return undefined;
  }
  const {
    canonicalKey: sessionKey,
    entry,
    agentId,
  } = source?.loaded ??
  (await loadGatewaySessionEntryReadOnlyInWorker({
    cfg: config.cfg,
    key: target.sessionKey,
    agentId: target.agentId,
    excludeInternalEffects: true,
  }));
  config.assertCurrent();
  if (resolveAgentHarnessSessionContextError(sessionKey, entry)) {
    return undefined;
  }
  const packageName = normalizeOptionalString(obj.packageName);
  const title = compactNodeEventText(
    normalizeOptionalString(obj.title) ?? "",
    MAX_NOTIFICATION_EVENT_TEXT_CHARS,
  );
  const text = compactNodeEventText(
    normalizeOptionalString(obj.text) ?? "",
    MAX_NOTIFICATION_EVENT_TEXT_CHARS,
  );

  let summary = `Notification ${change} (node=${nodeId} key=${key}`;
  if (packageName) {
    summary += ` package=${packageName}`;
  }
  summary += ")";
  if (change === "posted") {
    const messageParts = [title, text].filter(Boolean);
    if (messageParts.length > 0) {
      summary += `: ${messageParts.join(" - ")}`;
    }
  }

  const assertAcceptanceCurrent = () => {
    config.assertCurrent();
    source?.assertCurrent();
    opts?.assertSessionEventCurrent?.();
  };
  const expectedTarget = await captureSessionEventTargetForHost(agentId, sessionKey, {
    assertCaptureCurrent: assertAcceptanceCurrent,
    assertCurrent: source?.assertCurrent,
  });
  if (!(await isNodeEventConnectionCurrent(opts))) {
    return pairingChangedResult(evt.event);
  }
  assertAcceptanceCurrent();
  const eventOptions = withSystemEventOwner(
    {
      sessionKey,
      contextKey: `notification:${key}`,
      deliveryContext: expectedTarget.deliveryContext,
    },
    agentId,
  );
  const occurrence = enqueueSystemEventEntry(summary, eventOptions);
  if (occurrence) {
    try {
      const receipt = enqueueSessionEventForHost(summary, {
        agentId,
        sessionKey,
        source: "device",
        contextKey: eventOptions.contextKey,
        expectedTarget,
        occurrences: [occurrence],
        createIfMissing: true,
        assertAcceptanceCurrent,
        // Most notifications need no answer; the producer permits silence, provenance does not.
        replyExpectation: "optional",
      });
      source?.pending.push(receipt.settled);
      const accepted = await receipt.accepted;
      if (!accepted.ok) {
        throw new Error(accepted.error);
      }
      void receipt.settled.then((outcome) => {
        if (outcome.status !== "completed") {
          ctx.logGateway.warn(`notification event not delivered node=${nodeId}: ${outcome.status}`);
        }
      });
    } catch (error) {
      consumeSelectedSystemEventEntries(eventOptions.sessionKey, [occurrence]);
      throw error;
    }
  }
  return undefined;
}
