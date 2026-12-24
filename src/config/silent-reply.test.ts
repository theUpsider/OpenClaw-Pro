import { describe, expect, it } from "vitest";
import { resolveSilentReplySettings, resolveSilentTurnNoticeMode } from "./silent-reply.js";
import type { OpenClawConfig } from "./types.openclaw.js";

describe("silent reply config resolution", () => {
  it("requires a reply by default for every conversation type", () => {
    expect(resolveSilentReplySettings({ surface: "webchat" }).policy).toBe("disallow");
    expect(
      resolveSilentReplySettings({
        sessionKey: "agent:main:telegram:group:123",
        surface: "telegram",
      }).policy,
    ).toBe("disallow");
    expect(
      resolveSilentReplySettings({
        sessionKey: "agent:main:subagent:abc",
      }).policy,
    ).toBe("disallow");
  });

  it("applies configured group defaults only to group conversations", () => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          silentReply: {
            group: "allow",
          },
        },
      },
    };

    expect(resolveSilentReplySettings({ cfg, surface: "webchat" }).policy).toBe("disallow");
    expect(
      resolveSilentReplySettings({
        cfg,
        sessionKey: "agent:main:discord:group:123",
        surface: "discord",
      }).policy,
    ).toBe("allow");
    expect(resolveSilentReplySettings({ cfg, sessionKey: "agent:main:subagent:abc" }).policy).toBe(
      "disallow",
    );
  });

  it("lets surface overrides beat the default policy", () => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          silentReply: {
            group: "allow",
          },
        },
      },
      surfaces: {
        telegram: {
          silentReply: {
            group: "disallow",
          },
        },
      },
    };

    expect(
      resolveSilentReplySettings({
        cfg,
        sessionKey: "agent:main:telegram:group:123",
        surface: "telegram",
      }).policy,
    ).toBe("disallow");
  });
});

describe("silent turn notice config resolution", () => {
  it("defaults the finished-turn marker to on", () => {
    expect(resolveSilentTurnNoticeMode({})).toBe("on");
    expect(resolveSilentTurnNoticeMode({ surface: "discord" })).toBe("on");
  });

  it("applies the agent default to every surface", () => {
    const cfg: OpenClawConfig = {
      agents: { defaults: { silentTurnNotice: "off" } },
    };
    expect(resolveSilentTurnNoticeMode({ cfg })).toBe("off");
    expect(resolveSilentTurnNoticeMode({ cfg, surface: "discord" })).toBe("off");
  });

  it("lets surface overrides beat the agent default", () => {
    const cfg: OpenClawConfig = {
      agents: { defaults: { silentTurnNotice: "on" } },
      surfaces: { discord: { silentTurnNotice: "off" } },
    };
    expect(resolveSilentTurnNoticeMode({ cfg, surface: "Discord" })).toBe("off");
    expect(resolveSilentTurnNoticeMode({ cfg, surface: "telegram" })).toBe("on");
  });

  it("lets a surface opt back in over an off default", () => {
    const cfg: OpenClawConfig = {
      agents: { defaults: { silentTurnNotice: "off" } },
      surfaces: { webchat: { silentTurnNotice: "on" } },
    };
    expect(resolveSilentTurnNoticeMode({ cfg, surface: "webchat" })).toBe("on");
    expect(resolveSilentTurnNoticeMode({ cfg, surface: "discord" })).toBe("off");
  });
});
