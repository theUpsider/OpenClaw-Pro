import { it, expect } from "vitest";
import { isProfilePaused } from "../../agents/auth-profile-pause.js";
import { resetGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import {
  createModelsTestState,
  startModelsGateway,
  modelsTestConfig,
  connectModelsReader,
} from "./models-integration.test-support.js";
it("restricts pauses to admins, hides scripts and restores exclusions at restart", async () => {
  await using state = await createModelsTestState("auth-pause");
  const token = "test-pause-gateway-token";
  const cfg = modelsTestConfig(state, token);
  const profileId = "anthropic:personal";
  const input = { profileId, trigger: "return {fire:false}" };
  {
    await using first = await startModelsGateway(state, cfg, token);
    await using reader = await connectModelsReader(first.port, token);
    await expect(reader.request("models.auth.pause", input)).rejects.toThrow(/scope|admin/i);
    await first.client.request("models.auth.pause", input);
    expect(isProfilePaused(profileId)).toBe(true);
  }
  await resetGlobalSingletonLifecycleState(Symbol.for("openclaw.authProfilePauses"));
  expect(isProfilePaused(profileId)).toBe(false);
  await using second = await startModelsGateway(state, cfg, token);
  expect(isProfilePaused(profileId)).toBe(true);
  expect(await second.client.request("models.auth.pauses", {})).toEqual({
    pauses: [{ profileId, hasTrigger: true }],
  });
  await second.client.request("models.auth.resume", { profileId });
  expect(isProfilePaused(profileId)).toBe(false);
}, 360000);
