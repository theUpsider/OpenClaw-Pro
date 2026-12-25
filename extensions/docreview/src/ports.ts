import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CardFacts, CardFeedbackResult, FeedbackPorts } from "./lifecycle.js";

type Api = Pick<OpenClawPluginApi, "runtime">;

/**
 * The Workboard and session side of the review loop, through trusted in-process Gateway
 * dispatch. A missing Workboard plugin leaves card facts empty and the card step failing
 * (retried), never the review itself.
 */
export function createWorkboardPorts(api: Api): {
  cards: (ids: readonly string[]) => Promise<Map<string, CardFacts>>;
  feedback: FeedbackPorts;
} {
  const gateway = api.runtime.gateway;
  return {
    async cards(ids) {
      const payload = await gateway.request<{ cards?: Record<string, CardFacts> }>(
        "workboard.reviewRequests.context",
        { cardIds: [...ids] },
        { scopes: ["operator.read"] },
      );
      return new Map(Object.entries(payload?.cards ?? {}));
    },
    feedback: {
      async cardFeedback(input) {
        const result = await gateway.request<CardFeedbackResult>(
          "workboard.reviewRequests.feedback",
          { ...input },
          { scopes: ["operator.write"] },
        );
        return asOptionalRecord(result) ? result : {};
      },
      async sessionExists(agentId, sessionKey) {
        const result = await gateway.request<{ session?: unknown }>(
          "sessions.describe",
          { key: sessionKey, agentId },
          { scopes: ["operator.read"] },
        );
        return Boolean(asOptionalRecord(result)?.session);
      },
      async wake({ agentId, sessionKey, text, idempotencyKey }) {
        const system = api.runtime.system;
        const expectedTarget = await system.captureSessionEventTarget(agentId, sessionKey);
        const receipt = system.enqueueSessionEvent(text, {
          agentId,
          sessionKey,
          expectedTarget,
          contextKey: `docreview:feedback:${sessionKey}`,
          idempotencyKey,
          // Internal only: the agent's answer to this wake stays in the session and is never
          // delivered to a chat channel the session happens to be bound to.
          deliveryContext: { channel: "webchat" },
        });
        const accepted = await receipt.accepted;
        if (!accepted.ok) {
          throw new Error(`the creator's session refused the feedback: ${accepted.error}`);
        }
      },
    },
  };
}
