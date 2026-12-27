import { expect, it, vi } from "vitest";
import {
  loadProfilePauses,
  pauseProfile,
  listProfilePauses,
} from "../agents/auth-profile-pause.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { checkProfilePauses } from "./auth-profile-pause-checker.js";
it("releases a paused profile through a real headless condition", async () => {
  await withOpenClawTestState({ layout: "home" }, async () => {
    await loadProfilePauses();
    vi.stubEnv("OPENCLAW_SKIP_CRON", "0");
    vi.stubEnv("OPENCLAW_DISABLE_CRON_HOST_EXECUTION", "0");
    try {
      await pauseProfile({ profileId: "example:work", trigger: "return {fire: true};" });
      await checkProfilePauses(() => ({}), new AbortController().signal);
      expect(listProfilePauses()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
}, 45000);
