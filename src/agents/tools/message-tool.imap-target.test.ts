import { describe, expect, it } from "vitest";
import {
  normalizeMessageActionInput,
  resolveImplicitMessageActionTarget,
} from "../../infra/outbound/message-action-normalization.js";
import { resolveEffectiveCurrentChannelContext } from "./message-tool-discovery.js";

describe("message sends without an explicit target", () => {
  it.each([
    { route: {}, expected: "INBOX:sample", scenario: "falls back to the conversation ID" },
    {
      route: { currentMessagingTarget: "INBOX:sample" },
      expected: "INBOX:sample",
      scenario: "uses a matching messaging target",
    },
    {
      route: { currentMessagingTarget: "INBOX:reply" },
      expected: "INBOX:reply",
      scenario: "prefers the messaging target over a different conversation ID",
    },
  ])("a direct IMAP send $scenario", ({ route, expected }) => {
    const toolContext = {
      currentChannelProvider: "imap",
      currentChannelId: "INBOX:sample",
      currentChatType: "direct",
      ...route,
    } as const;

    expect(resolveImplicitMessageActionTarget(toolContext, "send")).toBe(expected);
    const input = normalizeMessageActionInput({
      action: "send",
      args: { message: "Sample reply" },
      toolContext,
    });
    expect(input.target).toBe(expected);
  });

  it.each(["dm", "direct"])(
    "uses the IMAP %s session peer when the WebChat conversation has a different ID",
    (chatType) => {
      const toolContext = resolveEffectiveCurrentChannelContext({
        currentChannelProvider: "webchat",
        currentChannelId: "browser-peer",
        agentSessionKey: `agent:example:imap:${chatType}:inbox:session-peer`,
      });

      expect(toolContext.currentChannelProvider).toBe("imap");
      expect(toolContext.currentMessagingTarget).toBe("inbox:session-peer");
      expect(resolveImplicitMessageActionTarget(toolContext, "send")).toBe("inbox:session-peer");
      const input = normalizeMessageActionInput({
        action: "send",
        args: { message: "Sample reply" },
        toolContext,
      });
      expect(input.target).toBe("inbox:session-peer");
    },
  );
});
