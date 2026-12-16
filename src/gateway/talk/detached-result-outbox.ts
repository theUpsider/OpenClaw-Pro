import { createHash } from "node:crypto";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSecretInputString } from "../../config/types.secrets.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import { fetchWithTimeout } from "../../utils/fetch-timeout.js";

// Hands a consult answer that finished after its Talk relay detached to the configured
// Ohr inbox. The Gateway decides exactly once per (device, session, run, kind) and retries
// with the same key until the inbox acknowledges it; the inbox deduplicates by key.
// Entries are process-local: a Gateway restart before acknowledgment drops them, and the
// answer stays in the conversation either way. Audible exactly-once is not a Gateway
// guarantee: a device can play an answer and crash before it acknowledges playback.

export type DetachedTalkResultSink = { url: string; token?: string };

/** The device and session bound when the consult was accepted. */
export type DetachedTalkResultTarget = { deviceId: string; sessionKey: string };

type PendingResult = {
  key: string;
  sink: DetachedTalkResultSink;
  deviceId: string;
  runId: string;
  body: string;
  attempts: number;
  warn: (message: string) => void;
  outcome: Deferred<boolean>;
};

const RESULT_KIND = "result";
const RETRY_DELAYS_MS = [250, 2_000, 10_000, 60_000, 300_000];
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PENDING_RESULTS = 64;
const MAX_SETTLED_KEYS = 1_024;

const pending = new Map<string, PendingResult>();
// Delivered or abandoned keys; a repeated final for the same run is never offered again.
const settled = new Set<string>();

/** Returns the configured sink, or undefined while delivery is disabled. */
export function resolveDetachedTalkResultSink(
  config: OpenClawConfig,
  warn: (message: string) => void,
): DetachedTalkResultSink | undefined {
  const inbox = config.talk?.ohrInbox;
  const url = inbox?.url?.trim();
  if (!url) {
    return undefined;
  }
  const token = resolveSecretInputString({
    value: inbox?.token,
    path: "talk.ohrInbox.token",
    defaults: config.secrets?.defaults,
    mode: "inspect",
  });
  if (token.status === "configured_unavailable") {
    warn("talk.ohrInbox.token is unavailable; detached Talk answers stay in the conversation");
    return undefined;
  }
  return token.value ? { url, token: token.value } : { url };
}

/** Stable inbox key: identical for every retry and every repeated final of one run. */
export function detachedTalkResultKey(target: DetachedTalkResultTarget, runId: string): string {
  const digest = createHash("sha256")
    .update(["rtd1", target.deviceId, target.sessionKey, runId, RESULT_KIND].join("|"))
    .digest("hex");
  return `rtd1-${digest.slice(0, 32)}`;
}

/**
 * Offers one detached answer. Returns undefined when this run was already offered; otherwise
 * the outcome: true once the inbox acknowledged the key, false when the entry was dropped.
 */
export function enqueueDetachedTalkResult(params: {
  sink: DetachedTalkResultSink;
  target: DetachedTalkResultTarget;
  runId: string;
  text: string;
  warn: (message: string) => void;
}): Promise<boolean> | undefined {
  const key = detachedTalkResultKey(params.target, params.runId);
  if (pending.has(key) || settled.has(key)) {
    return undefined;
  }
  if (pending.size >= MAX_PENDING_RESULTS) {
    remember(key);
    params.warn(
      `talk ohr inbox: outbox full; detached answer for run ${params.runId} stays in the conversation`,
    );
    return Promise.resolve(false);
  }
  const { deviceId, sessionKey } = params.target;
  const entry: PendingResult = {
    key,
    sink: params.sink,
    deviceId,
    runId: params.runId,
    body: JSON.stringify({
      deviceId,
      key,
      kind: RESULT_KIND,
      sessionKey,
      runId: params.runId,
      text: params.text,
      createdAtMs: Date.now(),
    }),
    attempts: 0,
    warn: params.warn,
    outcome: createDeferredCore<boolean>(),
  };
  pending.set(key, entry);
  void deliver(entry);
  return entry.outcome.promise;
}

async function deliver(entry: PendingResult): Promise<void> {
  entry.attempts += 1;
  let status: number | undefined;
  try {
    const response = await fetchWithTimeout(
      entry.sink.url,
      {
        method: "POST",
        // A redirect is a misconfigured endpoint; never forward the token elsewhere.
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "idempotency-key": entry.key,
          "x-device-id": entry.deviceId,
          ...(entry.sink.token ? { authorization: `Bearer ${entry.sink.token}` } : {}),
        },
        body: entry.body,
      },
      REQUEST_TIMEOUT_MS,
    );
    status = response.status;
    await response.body?.cancel();
  } catch {
    // The inbox may have stored the entry before its acknowledgment was lost; retry with the key.
  }
  if (status !== undefined && status >= 200 && status < 300) {
    settle(entry, true);
    return;
  }
  const rejected = status !== undefined && status < 500 && status !== 408 && status !== 429;
  const delayMs = RETRY_DELAYS_MS[entry.attempts - 1];
  if (rejected || delayMs === undefined) {
    settle(entry, false);
    // Endpoint, token, and answer text stay out of logs.
    entry.warn(
      `talk ohr inbox: dropped detached answer for run ${entry.runId} after ${entry.attempts} attempt(s) (${status === undefined ? "no response" : `HTTP ${status}`}); it stays in the conversation`,
    );
    return;
  }
  setTimeout(() => void deliver(entry), delayMs).unref();
}

function settle(entry: PendingResult, acknowledged: boolean): void {
  pending.delete(entry.key);
  remember(entry.key);
  entry.outcome.resolve(acknowledged);
}

function remember(key: string): void {
  settled.add(key);
  if (settled.size > MAX_SETTLED_KEYS) {
    const oldest = settled.values().next().value;
    if (oldest !== undefined) {
      settled.delete(oldest);
    }
  }
}
