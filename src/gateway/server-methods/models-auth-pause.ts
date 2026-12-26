import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import {
  listProfilePauses,
  pauseInputSchema,
  pauseProfile,
  resumeProfile,
} from "../../agents/auth-profile-pause.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";

const resumeInput = pauseInputSchema.pick({ profileId: true });
const invalid = () =>
  errorShape(ErrorCodes.INVALID_REQUEST, "Invalid auth profile pause parameters");
export const profilePauseHandlers: GatewayRequestHandlers = {
  "models.auth.pause": async (options) => {
    const parsed = pauseInputSchema.safeParse(options.params);
    if (!parsed.success) {
      return options.respond(false, undefined, invalid());
    }
    const input = parsed.data;
    if (
      [input.until, input.trigger, input.automation, input.quota].filter((v) => v !== undefined)
        .length !== 1 ||
      (input.until !== undefined && input.until <= Date.now())
    ) {
      return options.respond(false, undefined, invalid());
    }
    if (input.automation) {
      input.automation.after = Date.now();
    }
    await pauseProfile(input, readGatewayRequestMutationAuthority(options).assertCurrent);
    options.respond(true, { ok: true }, undefined);
  },
  "models.auth.resume": async (options) => {
    const parsed = resumeInput.safeParse(options.params);
    if (!parsed.success) {
      return options.respond(false, undefined, invalid());
    }
    await resumeProfile(
      parsed.data.profileId,
      readGatewayRequestMutationAuthority(options).assertCurrent,
    );
    options.respond(true, { ok: true }, undefined);
  },
  "models.auth.pauses": ({ respond, params }) => {
    if (Object.keys(params).length) {
      return respond(false, undefined, invalid());
    }
    const pauses = listProfilePauses().map(
      ({ profileId, reason, until, automation, quota, lastCheck, failed, trigger }) => ({
        profileId,
        reason,
        until,
        automation,
        quota,
        lastCheck,
        failed,
        hasTrigger: trigger ? true : undefined,
      }),
    );
    respond(true, { pauses }, undefined);
  },
};
