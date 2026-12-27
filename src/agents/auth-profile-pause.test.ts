import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  loadProfilePauses,
  pauseProfile,
  resumeProfile,
  isProfilePaused,
  listProfilePauses,
  recordPauseCheck,
} from "./auth-profile-pause.js";
import { createApiKeyCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import { resolveAuthProfileOrder, prependAuthProfilePin } from "./auth-profiles/order.js";

const profileId = "anthropic:personal";
const other = "anthropic:work";
it("overrides order, preferences and re-pins without changing cooldowns", async () => {
  await withOpenClawTestState({ layout: "home" }, async (state) => {
    await loadProfilePauses();
    const store = {
      version: 1,
      profiles: {
        [profileId]: createApiKeyCredential("anthropic", "synthetic"),
        [other]: createApiKeyCredential("anthropic", "synthetic-other"),
      },
      order: { anthropic: [profileId, other] },
      lastGood: { anthropic: profileId },
      usageStats: { [other]: { cooldownUntil: Date.now() + 120000, errorCount: 1 } },
    };
    const before = structuredClone(store);
    await state.writeAuthProfiles(store);
    const order = () =>
      resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        preferredProfile: profileId,
        readinessMode: "read-only",
      });
    const until = Date.now() + 60000;
    await pauseProfile({ profileId, until });
    const { resolveApiKeyFromProfiles } =
      await import("./models-config.providers.secret-helpers.js");
    expect(resolveApiKeyFromProfiles({ provider: "anthropic", store })?.profileId).toBe(other);
    expect(
      resolveApiKeyFromProfiles({ provider: "anthropic", store, profileIds: [profileId] }),
    ).toBeUndefined();
    const { resolveApiKeyForProfile } = await import("./auth-profiles/oauth.js");
    expect(await resolveApiKeyForProfile({ store, profileId })).toBeNull();
    expect(
      await resolveApiKeyForProfile({
        cfg: {},
        store,
        profileId,
        usageProbe: true,
        allowProfileFallback: false,
      }),
    ).toMatchObject({ apiKey: "synthetic" });
    expect(order()).toEqual([other]);
    expect(
      prependAuthProfilePin({ profileIds: order(), hasExplicitOrder: true }, profileId).profileIds,
    ).toEqual([other]);
    try {
      vi.setSystemTime(until);
      expect(order()).toEqual([profileId, other]);
      expect(listProfilePauses()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(store).toEqual(before);
  });
});
it("persists across readers, serializes writes and ignores stale checker results", async () => {
  await withOpenClawTestState({ layout: "home" }, async () => {
    await loadProfilePauses();
    await Promise.all([
      pauseProfile({ profileId, trigger: "return {fire:false}" }),
      pauseProfile({ profileId: other, until: Date.now() + 60000 }),
    ]);
    await loadProfilePauses();
    expect(listProfilePauses()).toHaveLength(2);
    const first = listProfilePauses().find((p) => p.profileId === profileId);
    if (!first) {
      throw new Error("Missing pause");
    }
    await recordPauseCheck(first, "error");
    expect(listProfilePauses()).toContainEqual(
      expect.objectContaining({ profileId, failed: true, lastCheck: expect.any(Number) }),
    );
    await pauseProfile({ profileId, quota: { op: "<=", percent: 50 } });
    await recordPauseCheck(first, "fire");
    expect(isProfilePaused(profileId)).toBe(true);
    await resumeProfile(profileId);
    await recordPauseCheck(first, "wait");
    expect(listProfilePauses().map((p) => p.profileId)).toEqual([other]);
  });
});
it("does not publish or persist a revoked pause", async () => {
  await withOpenClawTestState({ layout: "home" }, async () => {
    await loadProfilePauses();
    const { writeProfilePausesAsync } = await import("../state/config-machine-state-async.js");
    const stages: string[] = [];
    await expect(
      writeProfilePausesAsync(
        [{ profileId, id: "revoked", until: Date.now() + 60000 }],
        (stage) => {
          if (stage) {
            stages.push(stage);
          }
          if (stage === "commit") {
            throw new Error("authority revoked");
          }
        },
      ),
    ).rejects.toThrow();
    expect(stages).toContain("commit");
    expect(isProfilePaused(profileId)).toBe(false);
    await loadProfilePauses();
    expect(isProfilePaused(profileId)).toBe(false);
  });
});
