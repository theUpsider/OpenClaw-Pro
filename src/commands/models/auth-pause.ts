import { z } from "zod";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import type { ProfilePause } from "../../agents/auth-profile-pause.js";
import type { OwnerRequest } from "../../cli/local-state-owner.js";
import { callGateway } from "../../gateway/call.js";
import { ADMIN_SCOPE } from "../../gateway/operator-scopes.js";
import { type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";

export type PauseOptions = {
  until?: string;
  trigger?: string;
  untilAutomation?: string;
  untilQuota?: string[];
  reason?: string;
};

function checkedId(value: string) {
  if (!value.trim() || value !== value.trim() || /\p{Cc}/u.test(value)) {
    throw new Error("Provide a profile id from models auth list.");
  }
  return value;
}

function parsePauseCondition({ until, trigger, untilAutomation, untilQuota }: PauseOptions) {
  if (
    [until, trigger, untilAutomation, untilQuota].filter((value) => value !== undefined).length !==
    1
  ) {
    throw new Error(
      "Specify exactly one of --until, --trigger, --until-automation or --until-quota.",
    );
  }
  if (until !== undefined) {
    const time = Date.parse(until);
    if (
      !z.iso.datetime({ offset: true }).safeParse(until).success ||
      !Number.isFinite(time) ||
      time <= Date.now()
    ) {
      throw new Error("--until requires a future ISO timestamp with a time zone.");
    }
    return { until: time };
  }
  if (untilAutomation !== undefined) {
    if (!untilAutomation.trim() || /\p{Cc}/u.test(untilAutomation)) {
      throw new Error("--until-automation requires an automation job ID.");
    }
    return { automation: { jobId: untilAutomation.trim(), after: Date.now() } };
  }
  if (trigger !== undefined) {
    if (!trigger.trim()) {
      throw new Error("--trigger requires non-empty JavaScript.");
    }
    return { trigger };
  }
  const [field, op, raw] = untilQuota ?? [];
  const percent = Number(raw);
  if (
    untilQuota?.length !== 3 ||
    field !== "usedPercent" ||
    (op !== "<" && op !== "<=" && op !== ">" && op !== ">=") ||
    !raw ||
    !/^\d+(?:\.\d+)?$/.test(raw) ||
    percent > 100
  ) {
    throw new Error(
      "Use --until-quota usedPercent '<=' 50 with <, <=, > or >= and a percentage from 0 to 100.",
    );
  }
  return { quota: { op, percent } } satisfies Pick<ProfilePause, "quota">;
}

export async function modelsAuthPauseCommand(id: string, opts: PauseOptions, runtime: RuntimeEnv) {
  const profileId = checkedId(id);
  const reason = opts.reason?.trim();
  if (opts.reason !== undefined && (!reason || /\p{Cc}/u.test(opts.reason))) {
    throw new Error("--reason requires a single non-empty line.");
  }
  await callGateway({
    method: "models.auth.pause",
    scopes: [ADMIN_SCOPE],
    params: { profileId, ...parsePauseCondition(opts), ...(reason ? { reason } : {}) },
  });
  runtime.log(terminalText`Paused ${profileId}.`);
}

export async function modelsAuthResumeCommand(id: string, runtime: RuntimeEnv) {
  await callGateway({
    method: "models.auth.resume",
    scopes: [ADMIN_SCOPE],
    params: { profileId: checkedId(id) },
  });
  runtime.log(terminalText`Resumed ${id}.`);
}

type PauseSummary = Omit<ProfilePause, "id" | "trigger"> & { hasTrigger?: boolean };

async function profilePauseSummaries(requestOwner?: OwnerRequest) {
  const method = "models.auth.pauses";
  const { pauses } = requestOwner
    ? await requestOwner<{ pauses: PauseSummary[] }>(method, {})
    : await callGateway<{ pauses: PauseSummary[] }>({
        method,
        params: {},
        scopes: [ADMIN_SCOPE],
        timeoutMs: 3000,
      });
  if (!Array.isArray(pauses)) {
    throw new Error("Invalid Gateway auth pause response.");
  }
  return pauses;
}

export async function tryProfilePauseSummaries(requestOwner?: OwnerRequest) {
  return profilePauseSummaries(requestOwner).catch(() => []);
}

export function formatProfilePause(pause: PauseSummary) {
  const condition =
    pause.until !== undefined
      ? new Date(pause.until).toISOString()
      : pause.quota
        ? `usedPercent ${pause.quota.op} ${pause.quota.percent}`
        : pause.automation
          ? `automation ${pause.automation.jobId} fires`
          : "JavaScript trigger";
  const checked = pause.lastCheck === undefined ? "never" : new Date(pause.lastCheck).toISOString();
  return terminalText`paused until ${condition}${pause.reason ? `; reason: ${pause.reason}` : ""}; last check: ${checked}${pause.failed ? " (failed)" : ""}`;
}

export function logProfilePauses(pauses: PauseSummary[], runtime: RuntimeEnv) {
  for (const pause of pauses) {
    runtime.log(terminalText`- ${pause.profileId}: ${formatProfilePause(pause)}`);
  }
}

export async function modelsAuthPausesCommand(json: boolean, runtime: RuntimeEnv) {
  const pauses = await profilePauseSummaries();
  if (json) {
    writeRuntimeJson(runtime, { pauses });
  } else if (pauses.length) {
    logProfilePauses(pauses, runtime);
  } else {
    runtime.log("No paused auth profiles.");
  }
}
