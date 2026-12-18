import { createHash } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { listSessionTranscriptInstancesInWorker } from "../../config/sessions/session-history.js";
import { loadSessionTranscriptEvents } from "../../config/sessions/session-transcript-events.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSecretInputString } from "../../config/types.secrets.js";
import { createCorePluginStateKeyedStore } from "../../plugin-state/plugin-state-store.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { extractAssistantPhaseText } from "../../shared/chat-message-content.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";
import { isTalkAgentConsultFinalMessage } from "./agent-consult-transcript.js";

// Hands a consult answer that finished after its Talk relay detached to the configured Ohr inbox.
// An inbox-bound run is admitted only after its durable intent is recorded, before any answer
// exists. An offered answer's row carries its text until the inbox acknowledges it; when that row
// write fails, the answer stays in memory while the process lives, and each delivery attempt and
// the outbox stop, also during a retry wait, write the row again, also over a row recovery wrote
// with fewer of its answers, so storage that recovers before a restart still keeps it. The stop
// first joins the Talk teardown, so an answer a closing relay offers during shutdown counts. Every
// Gateway start resumes those rows, whatever the current inbox config, and recovers each remaining intent
// from the run's committed transcript final in any window of its conversation, so neither a
// failed write nor a restart loses the inbox copy. Live speech never releases an intent, because
// no provider confirms an answer was heard in full. An intent is released only when every window
// of its conversation was read and none holds its run's final: after the run settled, or once a
// relay cancellation aborted the run, which then waits for the delete. The relay pins each answer
// it stages to the intent as it stages it, so recovery merges those with the history, also an
// answer whose own append failed. A relay read that finds
// the run's answers pins them in its intent instead, so recovery offers exactly those, including
// answers whose own append failed, and never a final an aborted run commits later. A relay
// cancellation pins its abort time before that read, so recovery reads the history only up to
// the abort when the read's own pin or delete fails. Recovery never drops one:
// an intent without a final waits for the next start, and so does one whose conversation has
// any unreadable window, since that window may hold more of a steered run's answers and an
// offer is one entry per run. Undelivered rows are never deleted. Delivery
// is at least once per key: a lost acknowledgment resends the same key, so the inbox must
// deduplicate by key durably. Delivered keys are kept for 30 days, longer than any consult run
// lasts, so a repeated final is never offered again. Audible exactly-once is not a Gateway
// guarantee: a device can play an answer and crash before it acknowledges playback.

/** One committed answer, addressed to the device and inbox bound when the consult was accepted. */
export type DetachedTalkResult = {
  url: string;
  deviceId: string;
  sessionKey: string;
  runId: string;
  text: string;
};

/** An inbox-bound run and the conversation its answer commits to. */
export type DetachedTalkResultIntent = Omit<DetachedTalkResult, "text"> & {
  agentId: string;
  storePath: string;
};

type DeliveryOwner = { getConfig: () => OpenClawConfig; warn: (message: string) => void };

type PendingResult = {
  state: "pending";
  url: string;
  deviceId: string;
  runId: string;
  body: string;
};
// Intents written by earlier builds also carry `sessionId`, or `sessionIds` and `atMs`.
// Recovery reads the conversation's windows from its session store, never these fields, so
// every recorded intent shape recovers. `text` holds the answers a relay read pinned.
type StoredIntent = DetachedTalkResultIntent & { state: "intent" } & DetachedTalkResultPin;

/**
 * What a relay pins to its run's intent: the answers staged so far, as each is staged; the
 * answers a read found; or, when the history could not be read, the answers staged before it and
 * a cancelled run's abort time.
 */
export type DetachedTalkResultPin = { text?: string; staged?: string[]; abortedAtMs?: number };
type StoredResult = PendingResult | StoredIntent | { state: "delivered"; atMs: number };

const RESULT_KIND = "result";
// The last delay repeats until the inbox answers; an undelivered entry is never abandoned.
const RETRY_DELAYS_MS = [250, 2_000, 10_000, 60_000, 300_000];
const REQUEST_TIMEOUT_MS = 10_000;
// Delivered keys outlive any consult run, so a repeated final is never offered again.
const RETENTION_MS = 30 * 24 * 60 * 60_000;
// A restart can resume a large backlog; due attempts beyond this wait for a free slot.
const MAX_CONCURRENT_DELIVERIES = 4;

// Keys with a scheduled, queued, or in-flight attempt; the stored row stays the source of truth.
// Each started attempt holds its own marker, so an older attempt never clears a newer one.
const scheduled = new Map<string, ReturnType<typeof setTimeout> | symbol>();
const waitingForSlot: Array<(start: boolean) => void> = [];
let deliveriesInFlight = 0;
// Answers whose own row write failed, held while the process lives: every delivery attempt,
// also one a later start resumes, writes the row again until it holds the answer or the inbox
// acknowledged it.
const unrecorded = new Map<string, PendingResult>();
// Stop waits for durable writes and relay handoffs already in progress.
const recording = new Set<Promise<unknown>>();
// The last row write of each key. A key's writes run in order, so a release that read an intent
// never deletes the answer offered after that read.
const rowWrites = new Map<string, Promise<unknown>>();
let generation = 0;
// Deliveries start only while the outbox runs; rows written meanwhile resume on the next start.
let running = false;

function openStore() {
  return createCorePluginStateKeyedStore<StoredResult>({
    ownerId: "core:talk-ohr-inbox",
    namespace: "detached-results",
    // No count cap: overflow must not drop an answer or forget a delivered key.
    retention: "retained",
  });
}

function track<T>(write: Promise<T>): Promise<T> {
  recording.add(write);
  void write.then(
    () => recording.delete(write),
    () => recording.delete(write),
  );
  return write;
}

function writeRow<T>(key: string, write: () => Promise<T>): Promise<T> {
  const next = (rowWrites.get(key) ?? Promise.resolve()).then(write, write);
  const settled = next.catch(() => undefined);
  rowWrites.set(key, settled);
  void settled.then(() => {
    if (rowWrites.get(key) === settled) {
      rowWrites.delete(key);
    }
  });
  return track(next);
}

/**
 * Writes an answer only memory holds over any undelivered row, also one recovery wrote from a
 * pin or history that misses a steered run's later answers, and forgets it once the row holds
 * it. Resolves the row's earlier state; rejects when the write fails, and memory keeps it.
 */
function recordUnrecorded(
  key: string,
  entry: PendingResult,
): Promise<StoredResult["state"] | undefined> {
  const store = openStore();
  return writeRow(key, async () => {
    const row = await store.lookup(key);
    if (row?.state !== "delivered") {
      await store.register(key, entry);
    }
    return row?.state;
  }).then((state) => {
    // A newer answer for the key stays until its own write.
    if (unrecorded.get(key) === entry) {
      unrecorded.delete(key);
    }
    return state;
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

function pendingResult(result: DetachedTalkResult, key: string): PendingResult {
  const { url, deviceId, sessionKey, runId, text } = result;
  return {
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
}

/**
 * Records that a run's answer goes to the inbox unless it reaches live speech. Rejects when the
 * write fails; the caller then refuses the run, so every admitted run is recoverable.
 */
export async function recordDetachedTalkResultIntent(
  intent: DetachedTalkResultIntent,
): Promise<void> {
  const key = detachedTalkResultKey(intent);
  const row: StoredIntent = { state: "intent", ...intent };
  await writeRow(key, () => openStore().registerIfAbsent(key, row));
}

/**
 * Releases an intent whose run its relay aborted or that ended without a committed final. Resolves
 * once the delete commits and rejects when it fails; the intent then stays, and the next start
 * recovers it: it offers a committed answer, and keeps an intent without one.
 */
export async function releaseDetachedTalkResultIntent(
  result: Pick<DetachedTalkResult, "deviceId" | "sessionKey" | "runId">,
): Promise<void> {
  const key = detachedTalkResultKey(result);
  const store = openStore();
  await writeRow(key, () =>
    store.lookup(key).then((row) => (row?.state === "intent" ? store.delete(key) : false)),
  );
}

/**
 * Pins the answers a relay read found to its run's intent: recovery then offers exactly them,
 * including answers whose own append failed, never a final an aborted run commits after that
 * read. Each staged answer, a cancellation before its read, and a read that failed pin the staged
 * answers (and a cancellation's abort time) instead: recovery merges them with the history, read
 * only up to a pinned abort. Resolves once the write commits and rejects when it fails; the intent
 * then keeps its earlier pin. An offered answer stays as it is.
 */
export async function pinDetachedTalkResultIntent(
  result: Pick<DetachedTalkResult, "deviceId" | "sessionKey" | "runId"> & DetachedTalkResultPin,
): Promise<void> {
  const { text, staged, abortedAtMs } = result;
  // Stored rows hold no undefined fields.
  const pinned: DetachedTalkResultPin =
    text !== undefined
      ? { text }
      : { staged: staged ?? [], ...(abortedAtMs !== undefined ? { abortedAtMs } : {}) };
  const key = detachedTalkResultKey(result);
  const store = openStore();
  await writeRow(key, () =>
    store
      .lookup(key)
      .then((row) =>
        row?.state === "intent" ? store.register(key, { ...row, ...pinned }) : undefined,
      ),
  );
}

/** Keep a settled run's history read, pin and enqueue together through the shutdown flush. */
export function holdDetachedTalkResultHandoff(handoff: Promise<void>): void {
  void track(handoff);
}

/**
 * Takes custody of one detached answer and starts its delivery. Resolves "recorded" once its
 * row is committed, "duplicate" when the key was already offered or delivered, and
 * "unrecorded" when the write failed: the outbox then holds the answer in memory while the
 * process lives, and each delivery attempt, also after a later start, and each stop write its row
 * again until the row holds it or the inbox acknowledged it.
 */
export async function enqueueDetachedTalkResult(
  result: DetachedTalkResult,
  owner: DeliveryOwner,
): Promise<"recorded" | "duplicate" | "unrecorded"> {
  const key = detachedTalkResultKey(result);
  const entry = pendingResult(result, key);
  const store = openStore();
  let outcome: "recorded" | "duplicate" | "unrecorded";
  try {
    outcome = await writeRow(key, async () => {
      const row = await store.lookup(key);
      if (row?.state === "pending" || row?.state === "delivered") {
        return "duplicate" as const;
      }
      await store.register(key, entry);
      return "recorded" as const;
    });
  } catch {
    outcome = "unrecorded";
    unrecorded.set(key, entry);
    owner.warn(
      `talk ohr inbox: could not record the detached answer for run ${result.runId}; delivering it from memory and retrying the write`,
    );
  }
  if (outcome !== "duplicate") {
    schedule(key, entry, owner, 0);
  }
  return outcome;
}

/**
 * Resumes stored deliveries after a Gateway start. The returned handle stops retry timers, joins
 * the Talk teardown, writes the answers only memory holds, and waits for durable writes to
 * commit, so shutdown closes the state database after them.
 */
export function startDetachedTalkResultOutbox(
  owner: DeliveryOwner & {
    /** The Gateway's Talk teardown, whose relay closes can still offer answers during a stop. */
    drainTalkPersistence?: () => Promise<void>;
  },
): {
  name: string;
  stop: () => Promise<void>;
} {
  const startedGeneration = ++generation;
  running = true;
  // An answer a stop left unrecorded resumes in the same process, so its write is retried too.
  for (const [key, entry] of unrecorded) {
    schedule(key, entry, owner, 0);
  }
  // Every row resumes whatever the current config: each answer stays bound to the inbox its run
  // was accepted with, and one whose inbox is unset or changed waits on the slowest retry until
  // that inbox is configured again.
  const store = openStore();
  void track(
    store.entries().then(async (rows) => {
      const expired: string[] = [];
      for (const { key, value } of rows) {
        if (generation !== startedGeneration) {
          return;
        }
        if (value.state === "pending") {
          schedule(key, value, owner, 0);
        } else if (value.state === "intent") {
          await recoverIntent(key, value, owner);
        } else if (Date.now() - value.atMs > RETENTION_MS) {
          expired.push(key);
        }
      }
      if (expired.length > 0) {
        await store.deleteKeys(expired);
      }
    }),
  ).catch(() =>
    owner.warn("talk ohr inbox: could not resume detached answers; the next start retries"),
  );
  return {
    name: "talk-ohr-inbox",
    stop: async () => {
      // Fences attempts still in flight: their outcomes no longer touch rows or markers, so
      // the next start resends those rows with the same key.
      generation += 1;
      running = false;
      for (const timer of scheduled.values()) {
        if (typeof timer !== "symbol") {
          clearTimeout(timer);
        }
      }
      scheduled.clear();
      // Queued attempts never start; their rows stay pending for the next start.
      for (const release of waitingForSlot.splice(0)) {
        release(false);
      }
      // Closing live connections can start more handoffs. Talk reports its own failures.
      await owner.drainTalkPersistence?.().catch(() => {});
      // A relay that already closed or disconnected can still be pinning its answer. Wait
      // through enqueue so a failed write reaches memory before the final flush.
      await Promise.allSettled(recording);
      // The process may exit after this: an answer only memory holds is written now, so the next
      // process resumes its row. One whose write still fails resumes at a start in this process.
      await Promise.allSettled([...unrecorded].map(([key, entry]) => recordUnrecorded(key, entry)));
      await Promise.allSettled(recording);
    },
  };
}

/**
 * A run's one inbox entry: each distinct answer once, the committed finals merged with the
 * answers its relay staged. A run stages each final as it prepares it, before its append, so a
 * staged answer missing from the history (its append failed) keeps its place before the next
 * committed final it staged. Each pin holds every answer staged before it, so a committed final
 * missing from the staged answers (staged after their pin) follows all of them.
 */
export function joinDetachedTalkResultFinals(
  finals: readonly string[],
  staged: readonly string[] = [],
): string | undefined {
  const answers: string[] = [];
  let next = 0;
  for (const text of finals) {
    const found = staged.indexOf(text, next);
    const at = found < 0 ? staged.length : found;
    answers.push(...staged.slice(next, at));
    next = found < 0 ? at : at + 1;
    answers.push(text);
  }
  answers.push(...staged.slice(next));
  // A detaching close may append a copy of an answer; the first copy keeps its place.
  return answers.length > 0 ? [...new Set(answers)].join("\n\n") : undefined;
}

/**
 * The run's committed final answers from its conversation's durable history, in order, or none
 * when every window was read and none holds one. A steered run commits a final per answer.
 * Rejects when the windows cannot be listed or any of them cannot be read, since an unread
 * window may hold more of the run's answers. `abortedAtMs`, the abort time of a cancelled run,
 * leaves out each final committed in or after its millisecond, also one the run commits while
 * this reads; the answers staged before the abort cover those committed in its millisecond.
 */
export async function readDetachedTalkResultFinals(
  intent: Pick<DetachedTalkResultIntent, "agentId" | "sessionKey" | "storePath" | "runId">,
  abortedAtMs?: number,
): Promise<string[]> {
  const { agentId, sessionKey, storePath, runId } = intent;
  // Every transcript window of the conversation, most recently written first. The session
  // store commits a successor window before a run can write there, so the window holding the
  // final is listed however often the run and the conversation moved on since admission.
  const windows = await listSessionTranscriptInstancesInWorker({
    agentId,
    storePath,
    projection: "list",
    includeParticipants: false,
  });
  let unreadable: { error: unknown } | undefined;
  const finals: Array<{ text: string; atMs: number; createdAt: number; seq: number }> = [];
  for (const window of windows) {
    if (window.sessionKey !== sessionKey) {
      continue;
    }
    let events: Awaited<ReturnType<typeof loadSessionTranscriptEvents>>;
    try {
      events = await loadSessionTranscriptEvents({
        agentId,
        sessionKey,
        storePath,
        sessionId: window.sessionId,
      });
    } catch (error) {
      // The remaining windows are still read, so each start checks the whole conversation.
      unreadable ??= { error };
      continue;
    }
    events.forEach((event, seq) => {
      const record = asOptionalRecord(event);
      const message = record?.message;
      const text =
        readSessionTranscriptRunId(message) === runId && isTalkAgentConsultFinalMessage(message)
          ? extractAssistantPhaseText(message)
          : undefined;
      if (text) {
        // The transcript append owner stamps each event with its commit time.
        const atMs =
          typeof record?.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
        // The append samples its commit time before the insert, so a final the run commits
        // after the abort can carry the abort's millisecond. One saved before the abort was
        // staged before it, so the caller's staged answers keep it. One without a commit time
        // is kept rather than risk losing it.
        if (abortedAtMs !== undefined && atMs >= abortedAtMs) {
          return;
        }
        finals.push({
          text,
          atMs: Number.isNaN(atMs) ? Infinity : atMs,
          createdAt: window.sourceMetadata.createdAt,
          seq,
        });
      }
    });
  }
  if (unreadable) {
    // Inconclusive, even with finals found: offering only part of a steered run's answers would
    // lose the rest. Callers keep the intent, and the next start reads the conversation again.
    throw new Error("A transcript window of the conversation could not be read", {
      cause: unreadable.error,
    });
  }
  // Answers follow their commit time. The window listing is no chronology: it follows each
  // window's latest write, so a later write into an older window reorders it. A run writes to a
  // successor window only once the session store created it, so answers committed in the same
  // millisecond, and answers without a commit time, follow window creation, each window in its
  // append order.
  finals.sort((a, b) => a.atMs - b.atMs || a.createdAt - b.createdAt || a.seq - b.seq);
  return finals.map(({ text }) => text);
}

/** An intent left by a relay that detached or died: its run's committed final is the answer. */
async function recoverIntent(
  key: string,
  intent: StoredIntent,
  owner: DeliveryOwner,
): Promise<void> {
  const { url, deviceId, sessionKey, runId } = intent;
  let text: string | undefined;
  try {
    // Pinned answers are the run's entry: they include answers no transcript holds, and an
    // aborted run's history may hold a later final. Without them, the history up to a pinned
    // abort is merged with the answers the relay staged, pinned as each was staged.
    text =
      intent.text ??
      joinDetachedTalkResultFinals(
        await readDetachedTalkResultFinals(intent, intent.abortedAtMs),
        intent.staged,
      );
  } catch {
    owner.warn(
      `talk ohr inbox: could not read the answer for run ${runId}; the next start retries`,
    );
    return;
  }
  if (!text) {
    // Kept, never dropped: a resumed run may still commit a final, and the next start reads the
    // conversation again.
    return;
  }
  const entry = pendingResult({ url, deviceId, sessionKey, runId, text }, key);
  // Written only over the intent: an unrecorded answer this start resumed may have stored or
  // delivered the run's entry meanwhile. If this write fails the intent stays, and the next
  // start recovers it again.
  const store = openStore();
  const recovered = await writeRow(key, async () => {
    if ((await store.lookup(key))?.state !== "intent") {
      return false;
    }
    await store.register(key, entry);
    return true;
  }).catch(() => true);
  if (recovered) {
    schedule(key, entry, owner, 0);
  }
}

function schedule(key: string, entry: PendingResult, owner: DeliveryOwner, attempt: number): void {
  if (!running || scheduled.has(key)) {
    return;
  }
  const delayMs =
    attempt === 0 ? 0 : RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length) - 1];
  // The attempt belongs to the generation that scheduled it, even when its slot frees up later.
  const scheduledGeneration = generation;
  const timer = setTimeout(() => {
    const sending = Symbol(key);
    scheduled.set(key, sending);
    void withDeliverySlot(() =>
      deliver(key, entry, owner, attempt + 1, scheduledGeneration),
    ).finally(() => {
      if (scheduled.get(key) === sending) {
        scheduled.delete(key);
      }
    });
  }, delayMs);
  timer.unref();
  scheduled.set(key, timer);
}

async function withDeliverySlot(run: () => Promise<void>): Promise<void> {
  if (deliveriesInFlight < MAX_CONCURRENT_DELIVERIES) {
    deliveriesInFlight += 1;
  } else {
    const start = await new Promise<boolean>((resolve) => {
      waitingForSlot.push(resolve);
    });
    if (!start) {
      return;
    }
  }
  try {
    await run();
  } finally {
    // A finished delivery hands its slot straight to the next queued attempt.
    const next = waitingForSlot.shift();
    if (next) {
      next(true);
    } else {
      deliveriesInFlight -= 1;
    }
  }
}

async function deliver(
  key: string,
  scheduledEntry: PendingResult,
  owner: DeliveryOwner,
  attempts: number,
  deliveryGeneration: number,
): Promise<void> {
  // A slot handed over just before a stop wakes after it; that attempt sends nothing, and its
  // row stays pending for the next start.
  if (deliveryGeneration !== generation) {
    return;
  }
  // An answer only memory holds is the run's entry, also when this attempt resumed a row.
  const memory = unrecorded.get(key);
  const entry = memory ?? scheduledEntry;
  if (memory) {
    // Retried with each attempt, so the answer becomes durable once storage writes again.
    const stored = await recordUnrecorded(key, memory).catch(() => undefined);
    // Another attempt delivered the run's entry, or a stop fenced this one.
    if (stored === "delivered" || deliveryGeneration !== generation) {
      return;
    }
  }
  const outcome = await post(key, entry, owner.getConfig());
  // A stale outcome from before a stop: the row stays pending for the resumed generation.
  if (deliveryGeneration !== generation) {
    return;
  }
  if (outcome === "delivered") {
    unrecorded.delete(key);
    // If this write fails the row stays pending and the next start resends the same key.
    const delivered = { state: "delivered" as const, atMs: Date.now() };
    await writeRow(key, () => openStore().register(key, delivered)).catch(() =>
      owner.warn(
        `talk ohr inbox: delivered run ${entry.runId} but could not record it; a later start may resend the same key`,
      ),
    );
    return;
  }
  scheduled.delete(key);
  if (outcome === "retry") {
    if (attempts === RETRY_DELAYS_MS.length) {
      owner.warn(
        `talk ohr inbox: detached answer for run ${entry.runId} is still pending after ${attempts} attempts; retrying every ${RETRY_DELAYS_MS.at(-1)! / 60_000} minutes`,
      );
    }
    schedule(key, entry, owner, attempts);
    return;
  }
  // A blocked answer is kept, never deleted: it waits on the slowest retry, so restoring the
  // bound inbox or fixing the rejection resumes delivery with the same key.
  if (attempts < RETRY_DELAYS_MS.length) {
    // Endpoint, token, and answer text stay out of logs.
    owner.warn(
      `talk ohr inbox: detached answer for run ${entry.runId} is blocked (${outcome.blocked}); keeping it and retrying every ${RETRY_DELAYS_MS.at(-1)! / 60_000} minutes`,
    );
  }
  schedule(key, entry, owner, Math.max(attempts, RETRY_DELAYS_MS.length));
}

async function post(
  key: string,
  entry: PendingResult,
  config: OpenClawConfig,
): Promise<"delivered" | "retry" | { blocked: string }> {
  const inbox = config.talk?.ohrInbox;
  // The target was bound at acceptance; never redirect an answer to a different inbox.
  if (inbox?.url?.trim() !== entry.url) {
    return { blocked: inbox?.url ? "talk.ohrInbox.url changed" : "talk.ohrInbox.url is unset" };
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
    return { blocked: `HTTP ${response.status}` };
  } catch {
    // The inbox may have stored the entry before its acknowledgment was lost; retry with the key.
    return "retry";
  } finally {
    cleanup();
  }
}
