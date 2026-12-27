import { describe, expect, it, vi } from "vitest";
import { resetGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { loadProfilePauses, pauseProfile } from "./auth-profile-pause.js";
import type { ModelFallbackRunOptions } from "./model-fallback-attempt.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
import * as suspension from "./session-suspension.js";

describe("fallback profile pauses", () => {
  it("skips a paused primary, then restores its position on expiry", async () => {
    await withOpenClawTestState({ layout: "home", prefix: "fallback-pause-" }, async () => {
      await loadProfilePauses();
      const until = Date.now() + 60_000;
      await pauseProfile({ profileId: "anthropic:personal", until });
      const run = vi.fn(
        async (_provider: string, _model: string, options?: ModelFallbackRunOptions) =>
          options?.authProfileId,
      );
      const execute = () =>
        runWithModelFallback({
          cfg: {
            plugins: { enabled: false },
            agents: {
              defaults: {
                model: {
                  primary: "anthropic/claude-opus-5-5@anthropic:personal",
                  fallbacks: ["anthropic/claude-opus-5-5@anthropic:work"],
                },
              },
            },
          },
          provider: "anthropic",
          model: "claude-opus-5-5",
          manifestPlugins: [],
          skipAuthProfileRuntime: true,
          run,
        });
      expect((await execute()).result).toBe("anthropic:work");
      try {
        vi.setSystemTime(until + 1);
        expect((await execute()).result).toBe("anthropic:personal");
      } finally {
        vi.useRealTimers();
      }
      expect(run).toHaveBeenCalledTimes(2);
    });
  });
  it("loads persisted pauses on local fallback without gateway bootstrap", async () => {
    await withOpenClawTestState({ layout: "home" }, async () => {
      await loadProfilePauses();
      await pauseProfile({ profileId: "anthropic:personal", until: Date.now() + 60000 });
      await resetGlobalSingletonLifecycleState(Symbol.for("openclaw.authProfilePauses"));
      const run = vi.fn(async (provider: string) => provider);
      const result = await runWithModelFallback({
        cfg: { plugins: { enabled: false } },
        provider: "anthropic",
        model: "first",
        manifestPlugins: [],
        inheritedProfileId: "anthropic:personal",
        skipAuthProfileRuntime: true,
        fallbacksOverride: ["anthropic/second", "openai/third"],
        run,
      });
      expect(result.result).toBe("openai");
      expect(run).toHaveBeenCalledTimes(1);
    });
  });
  it("does not suspend a session when only a pause prevented execution", async () => {
    await withOpenClawTestState({ layout: "home" }, async () => {
      await loadProfilePauses();
      await pauseProfile({ profileId: "anthropic:personal", until: Date.now() + 60000 });
      const spy = vi.spyOn(suspension, "suspendSession").mockResolvedValue(undefined);
      const run = vi.fn(async () => "unexpected");
      try {
        await expect(
          runWithModelFallback({
            cfg: { plugins: { enabled: false } },
            provider: "anthropic",
            model: "first",
            manifestPlugins: [],
            sessionId: "synthetic-session",
            inheritedProfileId: "anthropic:personal",
            skipAuthProfileRuntime: true,
            fallbacksOverride: [],
            run,
          }),
        ).rejects.toThrow(/paused/);
        expect(run).not.toHaveBeenCalled();
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });
  it("skips a callback-pinned account before the attempt", async () => {
    await withOpenClawTestState({ layout: "home" }, async () => {
      await loadProfilePauses();
      await pauseProfile({ profileId: "anthropic:personal", until: Date.now() + 60_000 });
      const run = vi.fn(async (provider: string) => provider);
      const result = await runWithModelFallback({
        cfg: { plugins: { enabled: false } },
        provider: "anthropic",
        model: "claude-opus-5-5",
        manifestPlugins: [],
        resolveConfiguredAuthProfileId: (provider) =>
          provider === "anthropic" ? "anthropic:personal" : undefined,
        skipAuthProfileRuntime: true,
        fallbacksOverride: ["openai/gpt-5.4"],
        run,
      });
      expect(result.result).toBe("openai");
      expect(run).toHaveBeenCalledTimes(1);
    });
  });
  it("keeps independent environment auth available", async () => {
    await withOpenClawTestState(
      { layout: "home", prefix: "fallback-paused-provider-" },
      async (state) => {
        await loadProfilePauses();
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            "anthropic:personal": { type: "api_key", provider: "anthropic", key: "synthetic" },
          },
        });
        await pauseProfile({ profileId: "anthropic:personal", until: Date.now() + 60_000 });
        const run = vi.fn(async (provider: string) => provider);
        vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-env");
        try {
          const result = await runWithModelFallback({
            cfg: { plugins: { enabled: false } },
            agentDir: state.agentDir(),
            provider: "anthropic",
            model: "claude-opus-5-5",
            manifestPlugins: [],
            fallbacksOverride: ["openai/gpt-5.4"],
            run,
          });
          expect(result.result).toBe("anthropic");
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );
  });
  it("skips an unpinned provider with only paused accounts", async () => {
    await withOpenClawTestState(
      { layout: "home", prefix: "fallback-paused-provider-" },
      async (state) => {
        await loadProfilePauses();
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            "anthropic:personal": { type: "api_key", provider: "anthropic", key: "synthetic" },
          },
        });
        await pauseProfile({ profileId: "anthropic:personal", until: Date.now() + 60_000 });
        const run = vi.fn(async (provider: string) => provider);
        const result = await runWithModelFallback({
          cfg: { plugins: { enabled: false } },
          agentDir: state.agentDir(),
          provider: "anthropic",
          model: "claude-opus-5-5",
          manifestPlugins: [],
          fallbacksOverride: ["openai/gpt-5.4"],
          run,
        });
        expect(result.result).toBe("openai");
        expect(run).toHaveBeenCalledTimes(1);
        expect(result.attempts).toMatchObject([
          { code: "MODEL_FALLBACK_SKIPPED", error: expect.stringContaining("paused") },
        ]);
      },
    );
  });
});
