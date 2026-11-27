import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { getAgentRunLifecycleGeneration } from "../infra/agent-run-registry.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * Operator aggregate of sessions the restart did not resume. Standalone and read-only: it records
 * only what the Gateway restart path already lays down and writes no session state, schema, or
 * config. Every entry point fails soft — a fault is logged, never thrown, and an empty aggregate
 * yields no warning, so startup is never delayed.
 */

const log = createSubsystemLogger("status/startup-recovery");

/**
 * Legacy reason string found in pre-migration stores. It is a MATCH KEY only — classified
 * read-only when a persisted reason equals it (see the tombstone read below) and never emitted as
 * a runtime claim. The fork once wrote it from its now-deleted restart-recovery store; this module
 * only ever compares against it. Keep the value byte-identical so old rows still classify.
 */
export const DELEGATED_RECOVERY_SENDER_UNAVAILABLE_REASON =
  "delegated recovery sender authority is unavailable";

export type RestartRecoveryStoreTarget = { agentId?: string; storePath: string };

type Tombstone = {
  agentId: string;
  sessionKey: string;
  reason: string;
  delegated: boolean;
  unattended: boolean;
};

let generation: string | undefined;
const failures = new Map<string, string>();
const tombstones = new Map<string, Tombstone>();

/** A restart rotates the run lifecycle generation; records describe one generation only. */
function currentStore() {
  const next = getAgentRunLifecycleGeneration();
  if (generation !== next) {
    failures.clear();
    tombstones.clear();
    generation = next;
  }
  return { failures, tombstones };
}

/** Bound, redact, and sanitize untrusted diagnostic text for single-line operator output. */
const bound = (text: string, max: number, marker: string, reserve: number): string =>
  truncateWithMarker(sanitizeTerminalText(redactSensitiveText(text, { mode: "tools" })), max, {
    marker,
    reserve,
    trimEnd: true,
  });

/** Diagnostics never block startup: a fault is logged and the caller keeps its fallback. */
function guardedRead(
  fallback: string | undefined,
  run: () => string | undefined,
): string | undefined {
  try {
    return run();
  } catch (error) {
    log.warn(`startup recovery diagnostics did not complete: ${String(error)}`);
    return fallback;
  }
}

/** Record paths fail soft too: a fault is logged, never thrown out of the caller. */
function guardedWrite(run: () => void): void {
  try {
    run();
  } catch (error) {
    log.warn(`startup recovery diagnostics did not complete: ${String(error)}`);
  }
}

/**
 * Record a session restart recovery will not resume. A later read never removes it: the records
 * describe this lifecycle generation, and a restart clears them wholesale.
 */
export function recordStartupRecoveryTombstone(params: {
  agentId?: string;
  storePath: string;
  sessionKey: string;
  reason: string;
  unattended: boolean;
  lifecycleGeneration?: string;
}): void {
  guardedWrite(() => {
    if (
      params.lifecycleGeneration !== undefined &&
      params.lifecycleGeneration !== getAgentRunLifecycleGeneration()
    ) {
      return;
    }
    const reason =
      params.reason.trim() || "main-session restart recovery is tombstoned for this session";
    currentStore().tombstones.set(JSON.stringify([params.storePath, params.sessionKey]), {
      agentId: bound(params.agentId ?? "session store", 128, "…", 1),
      sessionKey: bound(params.sessionKey, 256, "…", 1),
      reason: bound(reason, 300, "…", 1),
      delegated: reason === DELEGATED_RECOVERY_SENDER_UNAVAILABLE_REASON,
      unattended: params.unattended,
    });
  });
}

/** Startup report for main sessions that will not resume until an operator replaces them. */
export function readStartupRecoveryTombstoneWarning(includeSensitive = true): string | undefined {
  return guardedRead(undefined, () => {
    const all = [...currentStore().tombstones.values()];
    const unattended = all.filter((tombstone) => tombstone.unattended);
    if (unattended.length === 0) {
      return undefined;
    }
    const delegated = unattended.filter((tombstone) => tombstone.delegated).length;
    const handled = all.length - unattended.length;
    // Derived category, not fork parity: the exact fork marker (sender authority lost) is not
    // persisted in R. We name only what legacy tombstones carry — a delegated/subagent session
    // the restart did not resume — and mark it as derived. "without notifying an operator" is not
    // derivable and must never appear in the warning text.
    const summary =
      `Restart recovery will not resume ${unattended.length} main session(s).` +
      (delegated > 0
        ? ` ${delegated} lost a delegated/subagent session without resumption (derived); the exact sender-authority distinction is not persisted.`
        : "") +
      (handled > 0 ? ` ${handled} other tombstoned session(s) already have a replacement.` : "");
    const hint =
      "Inspect the interrupted turn, then send a new message or use /new or /reset to replace the session; run openclaw doctor for stored tombstones.";
    const details = includeSensitive
      ? `\n${bound(
          unattended
            .toSorted(
              (a, b) =>
                Number(b.delegated) - Number(a.delegated) ||
                a.sessionKey.localeCompare(b.sessionKey),
            )
            .map((s) => `- ${s.agentId}: ${s.sessionKey} (${s.reason})`)
            .join("\n"),
          2000,
          "… (see openclaw doctor)",
          24,
        )}`
      : "";
    return `${summary}${details}\n${hint}`;
  });
}

/** A store result records its outcome; diagnostics never infer recovery from a reread. */
export function recordStartupRecoveryStoreResult(params: {
  target: RestartRecoveryStoreTarget;
  lifecycleGeneration: string;
  outcome: { ok: true } | { ok: false; error: unknown };
}): void {
  guardedWrite(() => {
    if (params.lifecycleGeneration !== getAgentRunLifecycleGeneration()) {
      return;
    }
    const key = JSON.stringify([params.target.agentId, params.target.storePath]);
    if (params.outcome.ok) {
      currentStore().failures.delete(key);
      return;
    }
    const error = `${params.target.agentId ?? "session store"}: ${String(params.outcome.error)}`;
    currentStore().failures.set(key, bound(error, 2000, "… (see recovery log)", 22));
  });
}

/** Report for session stores whose startup recovery did not complete. */
export function readStartupRecoveryWarning(includeSensitive = true): string | undefined {
  return guardedRead(undefined, () => {
    const pending = [...currentStore().failures.values()];
    if (pending.length === 0) {
      return undefined;
    }
    const summary = `Startup session recovery is incomplete for ${pending.length} session store(s).`;
    const hint =
      "Inspect the Gateway recovery logs and retry the affected session after repairing its store.";
    const details = includeSensitive
      ? `\n${bound(pending.map((f) => `- ${f}`).join("\n"), 2000, "… (see recovery log)", 22)}`
      : "";
    return `${summary}${details}\n${hint}`;
  });
}
