// Every adapter must preserve the same graceful-cancel window before escalation.
export const GRACEFUL_CANCEL_TIMEOUT_MS = 5_000;

/**
 * A re-armed timer that overshoots by less than this is ordinary scheduler
 * jitter (a few ms under load), not an event-loop stall; crediting that would
 * let an idle peer extend the window forever. The observed Gateway stall was
 * 6161 ms, so this slack is ~25x below the real signal while staying far above
 * timer drift.
 */
export const STALL_TOLERANT_MIN_OVERSHOOT_MS = 250;

/**
 * The graceful window is a **stall tolerance, not a latency budget**. It exists
 * so a cooperative peer can produce its receipt before the owner escalates; it
 * is not meant to bound steady-state latency. A stalled event loop makes that
 * deliberately cheap: the Gateway main thread was observed blocked for 6161 ms
 * while plugins loaded (tmp/katalyst-v6-window.log 21:24:52.644Z), during which
 * the peer could not even read the closing frame, let alone acknowledge it. A
 * pure wall clock spends the whole budget inside such a stall and then retires
 * the handshake without a receipt, which the host must treat as lost identity.
 *
 * So the deadline is bound to progress rather than to wall time: when a timer
 * armed for `delayMs` fires late, the loop was blocked and the block could not
 * have been peer progress, so the full remaining window resumes from the moment
 * control returns. A timer that fires on time is untouched, keeping the normal
 * path (observed ~50 ms) behaviourally identical to a plain wall clock. Raising
 * the raw number instead would only widen the window for an idle peer without
 * addressing the stall, which is why this is explicit here.
 */
export type StallTolerantGrace = {
  /** Absolute clock time (same clock as `now`) after which the grace expires. */
  readonly deadline: number;
  /** Current time on the same clock as `deadline`. */
  now(): number;
  /** Milliseconds left before the deadline; never negative. */
  remaining(at?: number): number;
  /**
   * Account for a timer armed at `armedAt` for `delayMs` that fired at
   * `firedAt`. Returns true when it ran late (the loop was stalled) and the
   * grace was resumed, so the caller must re-arm; false when the window
   * genuinely expired.
   */
  creditTimer(armedAt: number, delayMs: number, firedAt?: number): boolean;
};

export function createStallTolerantGrace(
  options: {
    graceMs?: number;
    deadline?: number;
    now?: () => number;
    /** When false the stall-resume is disabled (e.g. caller-owned budget). */
    resumable?: boolean;
  } = {},
): StallTolerantGrace {
  const now = options.now ?? Date.now;
  const graceMs = options.graceMs ?? GRACEFUL_CANCEL_TIMEOUT_MS;
  const resumable = options.resumable ?? true;
  let deadline = options.deadline ?? now() + graceMs;
  return {
    get deadline() {
      return deadline;
    },
    now,
    remaining(at = now()) {
      return Math.max(0, deadline - at);
    },
    creditTimer(armedAt, delayMs, firedAt = now()) {
      if (!resumable || firedAt - (armedAt + delayMs) < STALL_TOLERANT_MIN_OVERSHOOT_MS) {
        return false;
      }
      // Resume the full remaining window from the resume point; the stalled
      // interval cannot count as peer progress.
      deadline = firedAt + delayMs;
      return true;
    },
  };
}

/**
 * Await the `settled` condition until it resolves or the grace genuinely
 * expires. A timer that fires late (the loop was blocked) is credited and the
 * join retried, so only inactivity inside a running loop can expire the
 * window. Returns the settled value; false when the grace expired first.
 */
export async function awaitSettledWithinGrace(
  grace: StallTolerantGrace,
  settled: Promise<boolean>,
): Promise<boolean> {
  while (grace.remaining() > 0) {
    const armedAt = grace.now();
    const waitMs = grace.remaining();
    let firedTimer = false;
    const outcome = await Promise.race([
      settled,
      new Promise<false>((resolve) => {
        const timer = setTimeout(() => {
          firedTimer = true;
          resolve(false);
        }, waitMs);
        timer.unref?.();
      }),
    ]);
    if (!firedTimer) {
      return outcome;
    }
    grace.creditTimer(armedAt, waitMs);
  }
  return false;
}
