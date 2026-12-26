import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  listProfilePauses,
  recordPauseCheck,
  type ProfilePause,
} from "../agents/auth-profile-pause.js";
import { DEFAULT_CRON_ENABLED } from "../config/cron-limits.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isTruthyEnvValue } from "../infra/env.js";

type CheckResult = Parameters<typeof recordPauseCheck>[1];

async function checkTrigger(
  script: string,
  config: OpenClawConfig,
  signal: AbortSignal,
): Promise<CheckResult> {
  if (
    !(config.cron?.enabled ?? DEFAULT_CRON_ENABLED) ||
    config.cron?.triggers?.enabled === false ||
    process.env.OPENCLAW_SKIP_CRON === "1" ||
    isTruthyEnvValue(process.env.OPENCLAW_DISABLE_CRON_HOST_EXECUTION)
  ) {
    return "error";
  }
  const { runCodeModeScriptHeadless } = await import("../agents/code-mode-headless.js");
  const { clearToolSearchCatalog, createToolSearchCatalogRef, registerHeadlessToolSearchCatalog } =
    await import("../agents/tool-search-catalog.js");
  const { triggerStateNamespace } = await import("../cron/trigger-script-headless.js");
  signal.throwIfAborted();
  const catalogRef = createToolSearchCatalogRef();
  try {
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [] });
    const result = await runCodeModeScriptHeadless({
      ctx: { config, runtimeConfig: config, catalogRef, abortSignal: signal },
      code: script,
      wallClockMs: 30_000,
      signal,
      extraNamespaces: [triggerStateNamespace(null)],
    });
    if (result.status !== "completed") {
      return "error";
    }
    if (!isRecord(result.value) || typeof result.value.fire !== "boolean") {
      return "error";
    }
    return result.value.fire ? "fire" : "wait";
  } finally {
    clearToolSearchCatalog({ catalogRef });
  }
}

async function checkQuota(
  profileId: string,
  quota: NonNullable<ProfilePause["quota"]>,
  config: OpenClawConfig,
  signal: AbortSignal,
): Promise<CheckResult> {
  const { ensureAuthProfileStoreAsync } = await import("../agents/auth-profiles.js");
  const { resolveUsageProviderId } = await import("../infra/provider-usage.shared.js");
  const { loadProviderUsageSummary } = await import("../infra/provider-usage.load.js");
  const { listAgentIds, resolveAgentDir } = await import("../agents/agent-scope-config.js");
  const dirs = listAgentIds(config).map((id) => resolveAgentDir(config, id));
  let selected:
    | {
        agentDir: string | undefined;
        authStore: Awaited<ReturnType<typeof ensureAuthProfileStoreAsync>>;
      }
    | undefined;
  for (const agentDir of dirs.length ? dirs : [undefined]) {
    signal.throwIfAborted();
    const authStore = await ensureAuthProfileStoreAsync(agentDir, { allowKeychainPrompt: false });
    const candidate = authStore.profiles[profileId];
    if (!candidate) {
      continue;
    }
    if (selected && !isDeepStrictEqual(selected.authStore.profiles[profileId], candidate)) {
      return "error";
    }
    selected ??= { agentDir, authStore };
  }
  if (!selected) {
    return "error";
  }
  const { agentDir, authStore } = selected;
  const credential = authStore.profiles[profileId];
  const provider = resolveUsageProviderId(credential?.provider, {
    credentialType: credential?.type,
  });
  if (!provider) {
    return "error";
  }
  signal.throwIfAborted();
  const summary = await loadProviderUsageSummary({
    config,
    agentDir,
    authStore,
    providers: [provider],
    requiredAuthProfileId: profileId,
  });
  const snapshot = summary.providers.find(
    (row) => row.provider === provider && row.authProfileId === profileId,
  );
  if (!snapshot || snapshot.error || !snapshot.windows.length) {
    return "error";
  }
  const used = Math.max(...snapshot.windows.map((window) => window.usedPercent));
  if (!Number.isFinite(used)) {
    return "error";
  }
  const { op, percent } = quota;
  const fire = {
    "<": used < percent,
    "<=": used <= percent,
    ">": used > percent,
    ">=": used >= percent,
  }[op];
  return fire ? "fire" : "wait";
}

export async function checkProfilePauses(
  getConfig: () => OpenClawConfig,
  signal: AbortSignal,
  readAutomation?: (id: string) => { lastTriggerFireAtMs?: number } | undefined,
) {
  for (const pause of listProfilePauses()) {
    if (signal.aborted) {
      return;
    }
    if (pause.until !== undefined) {
      continue;
    }
    let result: CheckResult = "error";
    try {
      if (pause.automation) {
        const state = readAutomation?.(pause.automation.jobId);
        if (state) {
          result = (state.lastTriggerFireAtMs ?? 0) > pause.automation.after ? "fire" : "wait";
        }
      } else if (pause.trigger) {
        result = await checkTrigger(pause.trigger, getConfig(), signal);
      } else if (pause.quota) {
        result = await checkQuota(pause.profileId, pause.quota, getConfig(), signal);
      }
    } catch {
      result = "error";
    }
    if (!signal.aborted) {
      await recordPauseCheck(pause, result);
    }
  }
}
