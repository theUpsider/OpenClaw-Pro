# ADR: `goal_wait` — an explicit, durable wait for session goals (fork, opt-in)

Status: proposed · Scope: fork `OpenClaw-Pro`, branch `feat/goal-wait` (base `pro/main` @ a251dc43aec) · Default: off (`agents.defaults.experimental.goalWait`)

## Context (measured on this line)

- The goal loop advances only at turn end: `enqueueGoalContinuation` is called from the agent result path and the follow-up runner. There is no timer and no scanner for goals; the pending nudge lives in the in-process follow-up queue, nothing about it is persisted.
- Heartbeat, cron/system-event and exec-completion wakes do not resume a goal turn; a saved active goal does not restart work after a shutdown (see docs/tools/goal.md, "Automatic continuation").
- Result: an agent that must wait for an external condition either spins (burns tokens) or stalls silently (upstream failure class openclaw/openclaw#204319).

## Decision

Add a model-facing tool `goal_wait` together with a persisted wait state on the session goal, and make the goal continuation gate wait-aware. Waiting is explicit, visible, budgeted, durable, and ends in exactly one wake.

### Semantics (normative)

1. **Input**: exactly one of `until` (ISO-8601 with UTC offset) or `seconds` (positive integer, <= 86400); `reason` (required, 1..200 chars, no newlines); optional `max_wait` (duration like "4h"; default from config; hard cap 24h — the wait is clamped to it); optional `expect` (free text <= 200 chars, the condition being awaited, echoed in the wake prompt).
2. **Effect**: goal status stays `active`, objective and revision unchanged; the goal gains `wait = { untilMs, reason, expect?, kind: "until"|"duration", setAtMs, waitCount, totalWaitMs }` plus the goal-level counters `waitCount`/`totalWaitMs` of the current automation window, written through the existing goal write path so it survives restarts (goals are session state in the store). Both counter fields are optional in `SessionGoalSchema` so goals and goal-operation receipts persisted before this feature stay readable; absent counters count as `0`.
3. **Suppression**: while the wait has not expired and the switch is on, the goal continuation gate must not enqueue a continuation turn for that goal, and that must not be recorded as a failure/stall outcome.
4. **Exactly one wake**: when the wait has expired, exactly one continuation turn is enqueued for that goal with the wait-aware prompt (5), and the wait is cleared in the same write. Reconciliation is idempotent: a second pass sees no wait, so a restart cannot double-wake.
5. **Wake prompt**: objective verbatim + "You waited on purpose via goal_wait (reason: ..., expected: ...); this is not a stall. Check whether the awaited condition holds now and finish the remaining work. Call goal_wait again only for a NEW reason with new evidence; waits are counted and budgeted." + the existing completion/verification requirement.
6. **Cancellation**: a user turn admitted _after_ the wait was armed clears the wait and cancels the armed wake (the turn that armed the wait and the internal wake turn do not); `update_goal complete|blocked`, operator `paused`/`budget_limited`/`usage_limited` and `/goal` clear it. A wait never revives a non-active goal. `/goal resume` clears the wait and resets `waitCount`/`totalWaitMs` (fresh automation window).
7. **Budget / anti-chain**: `waitCount` (per wait) and `totalWaitMs` (sum) live on the goal and are returned by `get_goal`. Defaults: `maxWaitCount: 3`, `maxTotalWaitMs: 12h`. Beyond a limit the tool fails loudly (error names the limit), the goal gets the existing one-time attention marker (`kind: "wait-budget"`), and the pending wake fires immediately with "make progress, do not wait". A wait whose `reason` equals the immediately preceding wait's reason is rejected (no chained wait without new evidence).
8. **Durable wake (restart)**: the persisted goal is the anchor. While the process runs, one in-process timer targets the earliest due wait; after a restart (or when the deadline was missed) a reconciliation pass finds due waits and enqueues exactly one continuation through the same follow-up queue (queue custody unchanged, no second scheduler). Reconciliation runs at gateway startup (one scan per admitted session store, `reconcileGoalWaitsForStore` in `src/auto-reply/reply/goal-wait-startup.ts`, wired into `runGatewaySessionStartupMaintenance`) and on every admitted turn that reaches the continuation gate.
9. **Failure**: if the wait cannot be persisted, `goal_wait` fails loudly (never a silent no-op); likewise if no wake path can be armed or reconciled.
10. **Audit / visibility**: `goal_changed` session-state event on set and clear (existing recorder, summary `goal waiting until <ISO>` / `goal wait cleared`), `get_goal` returns `wait`, and the operator surfaces show "waiting until X — reason" plus "waited: Nx / total". The wait text never carries the objective.

### Config

`agents.defaults.experimental.goalWait` (boolean, default **false**) gates the tool's presence in the catalog (same pattern as the existing `verify_completion` opt-in in goal-tools.ts) and the gate behavior. With the switch off a stored `wait` is inert: no suppression, no wake, nothing changes for existing goals.

## Touched surfaces (verify each on this base)

| Surface                                                             | Change                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/agents/tools/goal-tools.ts`                                    | new `goal_wait` tool builder, catalog-visible only with the switch on                                         |
| goal tool registration / descriptor / tool catalog                  | register next to the existing goal tools (name the exact file on this line)                                   |
| `packages/gateway-protocol/src/schema/sessions-goal.ts`             | optional `wait` shape, goal-level wait counters, attention kind                                               |
| config schema (experimental flags owner)                            | `goalWait`                                                                                                    |
| `src/config/sessions/goals.ts` + goal transitions                   | persist/clear `wait`; clear on complete/blocked/pause/resume                                                  |
| `src/auto-reply/reply/goal-continuation.ts`                         | wait-aware eligibility (3), prompt (5), one-wake (4)                                                          |
| `src/auto-reply/reply/agent-runner-result.ts`, `followup-runner.ts` | call sites stay; wait logic lives in the coordinator, no duplicate owner                                      |
| new `src/auto-reply/reply/goal-wait.ts`                             | wait state, wake prompt, process timer + reconciliation pass                                                  |
| new `src/auto-reply/reply/goal-wait-startup.ts`                     | startup scan of a store's persisted waits (re-arm / wake)                                                     |
| `src/gateway/server-startup-session-migration.ts`                   | calls the startup scan per admitted store when the switch is on                                               |
| `src/auto-reply/reply/queue/state.ts`                               | unchanged (wake uses the existing queue)                                                                      |
| `docs/tools/goal.md`, `docs/specs/goal-wait.md`                     | new section / this ADR                                                                                        |
| tests                                                               | goal tools, goal continuation (wait suppression/cancel), wait unit tests, startup restart reconciliation test |

## Regression guard

Switch off by default and inert when off; the tool schema is built statically from config (prompt-prefix stability must stay green); no new owner beside the follow-up queue; the existing goal, goal-operation receipt and verification suites stay green with the switch off (`goals-operations.test.ts`), and `pnpm tsgo:core` stays green.

## Waits in spawned runs (implemented rule)

A wait belongs to the session that owns the goal **and** can be woken. The tool
applies that rule at call time, after the switch check, and refuses anything else
before it writes state.

The classification is the dispatcher's own, not a second notion of "session": the
tool asks `isSubagentEnvelopeSession` / `isVisibleSpawnedSession` and the active
session bindings (`listSessionBindingsBySessionAsync`) exactly as the session-event
routing in `src/auto-reply/reply/session-event-target.ts` does.

| Run                                                                                                                                         | `goal_wait`                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top-level session with its own active goal                                                                                                  | Allowed.                                                                                                                                                                                                                        |
| Visible spawned session (dashboard key, verified spawn lineage) with its own active goal                                                    | Allowed; the session can take the wake turn, and the wake is the same session-event path a top-level session uses.                                                                                                              |
| Bound subagent session (subagent key with an **active** session binding) that owns an active goal                                           | Allowed; session-event routing starts later turns on an active binding, so the wake has a destination.                                                                                                                          |
| Hidden one-shot run: a cron run (`agent:<id>:cron:<job>:run:<id>`) or a subagent-envelope session that is neither visible-spawned nor bound | Refused: `code: "goal-wait-oneshot-run"`, no wait stored, no timer armed.                                                                                                                                                       |
| ACP child                                                                                                                                   | Unchanged and unreachable: the ACP child receives no core OpenClaw tool surface (acpx may inject MCP bridges, and the bundled core bridge serves only `cron`/`openclaw`, never the goal tools). No config switch can expose it. |

The refusal text:

```text
goal_wait is not available in a one-shot run: this run ends with its result and cannot be woken. Do not wait here - report the external condition to the session that owns the goal; that session can wait.
```

Reachability needs three facts to agree, and the first two were missing before this
change: the tool is built only with the switch on, `goal_wait` must be in the
`agents` catalog section facts (it carries the shared `coding` profile, exactly
like `update_goal`), and the sandbox default allowlist must admit it. Factory and
handler read the _same_ config: the tool is built from the run's own resolved config,
and a run that carries no resolved config of its own advertises no `goal_wait` at
all - the factory never advertises a tool that the handler would then refuse.

With the switch off a stored wait stays inert even when a timer was armed while it
was on: the timer resolves the switch when it fires
(`resolveGoalWaitRuntimeSwitch`), never at arm time.

### Durability finding (open)

The merged wake path clears the persisted wait **before** the wake it dispatches is
durably accepted: `reconcileGoalWait` (`src/auto-reply/reply/goal-wait.ts`) calls
`clearSessionGoalWait` and only then `params.wake(...)`, whose session-event receipt
is discarded; the turn-end owner (`enqueueGoalContinuation`) clears the due wait
before several later checks can still return `false`. A process death or a failed
dispatch inside that window loses the wake permanently: the next reconciliation finds
no wait, so the goal stalls silently - the exact failure class this ADR removes.

Measured on this line with the real reconcile path, a real session store and a wake
that dies in the window: `waitStillStored: false`, restart outcome
`{scanned: 0, pending: 0, woke: 0}`, `modelTurnsEnqueued: 0`. Closing it needs a
wait instance identity that the durable input owner can recognize on replay, so the
clear can move behind durable acceptance without turning the at-most-once guarantee
into a double wake. That is a storage-contract change and is deliberately out of
scope here; this change therefore keeps spawned-session support at what the queue
path already proves and does not claim crash-safe wake delivery.

## Non-goals

Condition scripts/watchers (`expect` is text only), replacing cron/standing orders, and any behavior change for goals while the switch is off.
