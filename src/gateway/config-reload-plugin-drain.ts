import { hashStableJson } from "../plugins/installed-plugin-index-hash.js";
import {
  getPluginRuntimeGeneration,
  PluginRuntimeApplicationError,
  type PluginRuntimeApplication,
} from "../plugins/lifecycle.js";
import { isConfigReloadSuperseded } from "./config-reload-candidates.js";
import type { GatewayReloadPlan } from "./config-reload-plan.js";

/** First wait before an identical lifecycle replacement may rerun after a drain failure. */
export const LIFECYCLE_DRAIN_RETRY_BACKOFF_MS = 30_000;
/** Repeated identical failures double the wait up to this bound. */
export const LIFECYCLE_DRAIN_RETRY_BACKOFF_MAX_MS = 8 * 60_000;
const LIFECYCLE_DRAIN_RETRY_MAX_KEYS = 16;

/** An identical lifecycle replacement is refused while its last drain failure backs off. */
export class PluginLifecycleRetryBackoffError extends Error {
  constructor(
    readonly retryAfterMs: number,
    options: { cause: PluginRuntimeApplicationError },
  ) {
    super(
      `An identical plugin replacement failed during drain and is backing off for ${Math.ceil(retryAfterMs / 1000)}s; ` +
        "retry after that, change the plugin config, or reload with --wait to wait for the failed plugin's work. " +
        `Last failure: ${options.cause.message}`,
      options,
    );
    this.name = "PluginLifecycleRetryBackoffError";
  }
}

/**
 * Explicit lifecycle requests that repeat an uncommitted drain failure over unchanged
 * inputs and generation back off exponentially instead of each running a generation.
 * Automatic (file/write) drain failures keep the reloader's own retry bookkeeping.
 */
export function createConfigPluginDrainTracker() {
  // Keyed so an unrelated failure in between cannot reset another request's backoff.
  const lifecycleRetries = new Map<
    string,
    { error: PluginRuntimeApplicationError; failures: number; retryAtMs: number }
  >();
  let lifecycleRetryGeneration: number | undefined;
  // Generation each request key started from, to tell a refused drain from a recovered one.
  const attemptGenerations = new Map<string, number>();
  // Inputs identify the persisted config and install records the plan was built from.
  const lifecycleRetryKey = (plan: GatewayReloadPlan, inputs: unknown) =>
    plan.pluginLifecycle &&
    hashStableJson({
      pluginIds: plan.pluginLifecycle.pluginIds.toSorted(),
      reason: plan.pluginLifecycle.reason,
      expectedSourceDigests: plan.pluginLifecycle.expectedSourceDigests ?? null,
      changedPaths: plan.changedPaths.toSorted(),
      inputs,
    });
  return {
    assertCanApply(plan: GatewayReloadPlan, inputs: unknown) {
      if (lifecycleRetryGeneration !== getPluginRuntimeGeneration()) {
        lifecycleRetries.clear();
      }
      const key = lifecycleRetryKey(plan, inputs);
      if (key) {
        attemptGenerations.delete(key);
        if (attemptGenerations.size >= LIFECYCLE_DRAIN_RETRY_MAX_KEYS) {
          attemptGenerations.delete(attemptGenerations.keys().next().value!);
        }
        attemptGenerations.set(key, getPluginRuntimeGeneration());
      }
      const retry = key ? lifecycleRetries.get(key) : undefined;
      const retryAfterMs = retry ? retry.retryAtMs - Date.now() : 0;
      if (retry && retryAfterMs > 0 && !plan.pluginLifecycle?.waitForDrain) {
        throw new PluginLifecycleRetryBackoffError(retryAfterMs, { cause: retry.error });
      }
    },
    recordFailure(plan: GatewayReloadPlan, error: unknown, inputs: unknown) {
      const key = lifecycleRetryKey(plan, inputs);
      if (
        !key ||
        !(error instanceof PluginRuntimeApplicationError) ||
        error.details.phase !== "drain" ||
        error.details.committed ||
        isConfigReloadSuperseded(error)
      ) {
        return;
      }
      // A drain that timed out and was recovered into a new generation left a consistent
      // runtime; the identical request may run again at once against that generation.
      if (attemptGenerations.get(key) !== getPluginRuntimeGeneration()) {
        lifecycleRetries.delete(key);
        return;
      }
      // Recovery has already republished the restored generation when the failure arrives.
      if (lifecycleRetryGeneration !== getPluginRuntimeGeneration()) {
        lifecycleRetries.clear();
        lifecycleRetryGeneration = getPluginRuntimeGeneration();
      }
      const failures = (lifecycleRetries.get(key)?.failures ?? 0) + 1;
      lifecycleRetries.delete(key);
      if (lifecycleRetries.size >= LIFECYCLE_DRAIN_RETRY_MAX_KEYS) {
        lifecycleRetries.delete(lifecycleRetries.keys().next().value!);
      }
      lifecycleRetries.set(key, {
        error,
        failures,
        retryAtMs:
          Date.now() +
          Math.min(
            LIFECYCLE_DRAIN_RETRY_BACKOFF_MS * 2 ** (failures - 1),
            LIFECYCLE_DRAIN_RETRY_BACKOFF_MAX_MS,
          ),
      });
    },
    applied(plan: GatewayReloadPlan, runtime?: PluginRuntimeApplication, inputs?: unknown) {
      // Success ends this request's backoff even when it kept the generation (an unchanged
      // id-less refresh), so a later failure starts again at the first wait.
      const key = runtime && lifecycleRetryKey(plan, inputs);
      if (key) {
        lifecycleRetries.delete(key);
      }
    },
  };
}
