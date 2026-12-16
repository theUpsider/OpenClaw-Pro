import { createHash } from "node:crypto";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSecretInputString } from "../../config/types.secrets.js";
import { createCorePluginStateKeyedStore } from "../../plugin-state/plugin-state-store.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";

// Hands a consult answer that finished after its Talk relay detached to the configured Ohr inbox.
// Entries stay in the shared state database until the inbox acknowledges them, so a Gateway
// restart resumes delivery. Delivery is at least once per key: a lost acknowledgment resends
// the same key, so the inbox must deduplicate by key durably. Delivered keys are kept for
// 30 days, longer than any consult run lasts, so a repeated final is never offered again.
// Audible exactly-once is not a Gateway guarantee: a device can play an answer and crash
// before it acknowledges playback.

/** One committed answer, addressed to the device and inbox bound when the consult was accepted. */
export type DetachedTalkResult = {
  url: string;
  deviceId: string;
  sessionKey: string;
  runId: string;
  text: string;
};

type DeliveryOwner = { getConfig: () => OpenClawConfig; warn: (message: string) => void };

type PendingResult = { state: "pending"; url: string; deviceId: string; runId: string; body: string };
type StoredResult = PendingResult | { state: "delivered"; atMs: number };

const RESULT_KIND = "result";
// The last delay repeats until the inbox answers; an undelivered entry is never abandoned.
const RETRY_DELAYS_MS = [250, 2_000, 10_000, 60_000, 300_000];
const REQUEST_TIMEOUT_MS = 10_000;
const DELIVERED_RETENTION_MS = 30 * 24 * 60 * 60_000;

// Keys with a scheduled or in-flight attempt; the stored row stays the source of truth.
const scheduled = new Map<string, ReturnType<typeof setTimeout> | "sending">();
let generation = 0;

function openStore() {
  return createCorePluginStateKeyedStore<StoredResult>({
    ownerId: "core:talk-ohr-inbox",
    namespace: "detached-results",
    // No count cap: overflow must not drop an answer or forget a delivered key.
    retention: "retained",
  });
}

/** Stable inbox key: identical for every retry and every repeated final of one run. */
export function detachedTalkResultKey(
  result: Pick<DetachedTalkResult, "deviceId" | "sessionKey" | "runId">,
): string {
  const digest = createHash("sha256")
    .update(["rtd1", result.deviceId, result.sessionKey, result.runId, RESULT_KIND].join("|"))
    .digest("hex");
  return `rtd1-${digest.slice(0, 32)}`;
}

/**
 * Records one detached answer and starts its delivery. Returns false when the key was already
 * recorded (pending or delivered) or could not be saved.
 */
export async function enqueueDetachedTalkResult(
  result: DetachedTalkResult,
  owner: DeliveryOwner,
): Promise<boolean> {
  const key = detachedTalkResultKey(result);
  const { url, deviceId, sessionKey, runId, text } = result;
  const entry: PendingResult = {
    state: "pending",
    url,
    deviceId,
    runId,
    body: JSON.stringify({
      deviceId,
      key,
      kind: RESULT_KIND,
      sessionKey,
      runId,
      text,
      createdAtMs: Date.now(),
    }),
  };
  let recorded: boolean;
  try {
    recorded = await openStore().registerIfAbsent(key, entry);
  } catch {
    owner.warn(
      `talk ohr inbox: could not record the detached answer for run ${runId}; it stays in the conversation`,
    );
    return false;
  }
  if (recorded) {
    schedule(key, entry, owner, 0);
  }
  return recorded;
}

/** Resumes stored deliveries after a Gateway start; the returned handle stops retry timers. */
export function startDetachedTalkResultOutbox(owner: DeliveryOwner): {
  name: string;
  stop: () => void;
} {
  const startedGeneration = ++generation;
  // Rows survive while the inbox is unset; they resume when the same inbox is configured.
  if (owner.getConfig().talk?.ohrInbox?.url?.trim()) {
    const store = openStore();
    void store
      .entries()
      .then(async (rows) => {
        const expired: string[] = [];
        for (const { key, value } of rows) {
          if (value.state === "pending") {
            if (generation === startedGeneration) {
              schedule(key, value, owner, 0);
            }
          } else if (Date.now() - value.atMs > DELIVERED_RETENTION_MS) {
            expired.push(key);
          }
        }
        if (expired.length > 0) {
          await store.deleteKeys(expired);
        }
      })
      .catch(() =>
        owner.warn("talk ohr inbox: could not resume detached answers; the next start retries"),
      );
  }
  return {
    name: "talk-ohr-inbox",
    stop: () => {
      generation += 1;
      for (const timer of scheduled.values()) {
        if (timer !== "sending") {
          clearTimeout(timer);
        }
      }
      scheduled.clear();
    },
  };
}

function schedule(key: string, entry: PendingResult, owner: DeliveryOwner, attempt: number): void {
  if (scheduled.has(key)) {
    return;
  }
  const delayMs =
    attempt === 0 ? 0 : RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length) - 1];
  const timer = setTimeout(() => {
    scheduled.set(key, "sending");
    void deliver(key, entry, owner, attempt + 1).finally(() => {
      if (scheduled.get(key) === "sending") {
        scheduled.delete(key);
      }
    });
  }, delayMs);
  timer.unref();
  scheduled.set(key, timer);
}

async function deliver(
  key: string,
  entry: PendingResult,
  owner: DeliveryOwner,
  attempts: number,
): Promise<void> {
  const deliveryGeneration = generation;
  const outcome = await post(key, entry, owner.getConfig());
  if (outcome === "delivered") {
    // If this write fails the row stays pending and the next start resends the same key.
    await openStore()
      .register(key, { state: "delivered", atMs: Date.now() })
      .catch(() =>
        owner.warn(
          `talk ohr inbox: delivered run ${entry.runId} but could not record it; a later start may resend the same key`,
        ),
      );
    return;
  }
  if (outcome === "retry") {
    if (attempts === RETRY_DELAYS_MS.length) {
      owner.warn(
        `talk ohr inbox: detached answer for run ${entry.runId} is still pending after ${attempts} attempts; retrying every ${RETRY_DELAYS_MS.at(-1)! / 60_000} minutes`,
      );
    }
    if (deliveryGeneration === generation) {
      scheduled.delete(key);
      schedule(key, entry, owner, attempts);
    }
    return;
  }
  await openStore()
    .delete(key)
    .catch(() => undefined);
  // Endpoint, token, and answer text stay out of logs.
  owner.warn(
    `talk ohr inbox: dropped detached answer for run ${entry.runId} after ${attempts} attempt(s) (${outcome.dropped}); it stays in the conversation`,
  );
}

async function post(
  key: string,
  entry: PendingResult,
  config: OpenClawConfig,
): Promise<"delivered" | "retry" | { dropped: string }> {
  const inbox = config.talk?.ohrInbox;
  // The target was bound at acceptance; never redirect an answer to a different inbox.
  if (inbox?.url?.trim() !== entry.url) {
    return { dropped: inbox?.url ? "talk.ohrInbox.url changed" : "talk.ohrInbox.url is unset" };
  }
  const token = resolveSecretInputString({
    value: inbox.token,
    path: "talk.ohrInbox.token",
    defaults: config.secrets?.defaults,
    mode: "inspect",
  });
  if (token.status === "configured_unavailable") {
    return "retry";
  }
  // The endpoint stays out of timeout logs as well.
  const { signal, cleanup } = buildTimeoutAbortSignal({
    timeoutMs: REQUEST_TIMEOUT_MS,
    logTimeout: false,
  });
  try {
    const response = await fetch(entry.url, {
      method: "POST",
      // A redirect is a misconfigured endpoint; never forward the token elsewhere.
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "idempotency-key": key,
        "x-device-id": entry.deviceId,
        ...(token.value ? { authorization: `Bearer ${token.value}` } : {}),
      },
      body: entry.body,
      signal,
    });
    await response.body?.cancel();
    if (response.status >= 200 && response.status < 300) {
      return "delivered";
    }
    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      return "retry";
    }
    return { dropped: `HTTP ${response.status}` };
  } catch {
    // The inbox may have stored the entry before its acknowledgment was lost; retry with the key.
    return "retry";
  } finally {
    cleanup();
  }
}
