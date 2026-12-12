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
4. **Exactly one wake**: when the wait has expired, one continuation turn is enqueued for that goal with the wait-aware prompt (5). The wake is accepted **first** and the wait is cleared only afterwards, with a conditional clear bound to the observed incarnation, goal and timestamps. Reconciliation is idempotent: a second pass either finds the wait still stored (the wake never landed - retry) or meets the same wait identity already accepted by the durable input owner (replay onto one input, never a second turn).
5. **Wake prompt**: objective verbatim + "You waited on purpose via goal_wait (reason: ..., expected: ...); this is not a stall. Check whether the awaited condition holds now and finish the remaining work. Call goal_wait again only for a NEW reason with new evidence; waits are counted and budgeted." + the existing completion/verification requirement.
6. **Cancellation**: a user turn admitted _after_ the wait was armed clears the wait and cancels the armed wake (the turn that armed the wait and the internal wake turn do not); `update_goal complete|blocked`, operator `paused`/`budget_limited`/`usage_limited` and `/goal` clear it. A wait never revives a non-active goal. `/goal resume` clears the wait and resets `waitCount`/`totalWaitMs` (fresh automation window).
7. **Budget / anti-chain**: `waitCount` (per wait) and `totalWaitMs` (sum) live on the goal and are returned by `get_goal`. Defaults: `maxWaitCount: 3`, `maxTotalWaitMs: 12h`. Beyond a limit the tool fails loudly (error names the limit), the goal gets the existing one-time attention marker (`kind: "wait-budget"`), and the pending wake fires immediately with "make progress, do not wait". A wait whose `reason` equals the immediately preceding wait's reason is rejected (no chained wait without new evidence).
8. **Durable wake (restart)**: the persisted goal is the anchor. While the process runs, one in-process timer targets the earliest due wait; after a restart (or when the deadline was missed) a reconciliation pass finds due waits and enqueues one continuation through the same follow-up queue (queue custody unchanged, no second scheduler). The timer is created outside the arming invocation's caller identity and its reconciliation runs as Gateway-owned detached work, so a wake is not rejected when the run that armed the wait has ended.

The guarantee is **at-least-once discovery, exactly one durable acceptance, and at most one independently admitted wake per wait identity**. Discovery may repeat (timer, turn gate, startup scan); acceptance is one durable input, keyed by a versioned identity of `(agent, canonical session key, incarnation, goal, setAtMs, untilMs)`; a wake needs one admitted turn. Reconciliation runs at gateway startup (one scan per admitted session store, `reconcileGoalWaitsForStore` in `src/auto-reply/reply/goal-wait-startup.ts`, wired into `runGatewaySessionStartupMaintenance`) and on every admitted turn that reaches the continuation gate. 9. **Failure**: if the wait cannot be persisted, `goal_wait` fails loudly (never a silent no-op); likewise if no wake path can be armed or reconciled. 10. **Audit / visibility**: `goal_changed` session-state event on set and clear (existing recorder, summary `goal waiting until <ISO>` / `goal wait cleared`), `get_goal` returns `wait`, and the operator surfaces show "waiting until X — reason" plus "waited: Nx / total". The wait text never carries the objective.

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

A wait belongs to the session that owns the goal **and** can take the wake it
would arm. The tool applies that rule at call time, after the switch check, and
refuses every other run before it writes state.

The classification is the dispatcher's own, not a second notion of "session": the
tool asks `isSubagentEnvelopeSession` - with the same session-entry read
`src/auto-reply/reply/session-event-target.ts` uses - and `isCronRunSessionKey`.

| Run                                                                                                                                                                              | `goal_wait`                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top-level session that owns an active goal                                                                                                                                       | Allowed.                                                                                                                                                                                                                        |
| Cron run (`agent:<id>:cron:<job>:run:<id>`)                                                                                                                                      | Refused: `code: "goal-wait-unwakeable-run"`, no wait stored, no timer armed.                                                                                                                                                    |
| Every subagent-envelope session: hidden child, nested grandchild, incognito child, visible spawn (dashboard key with stored spawn lineage), child with an active session binding | Refused, same code, same no-op. A binding changes nothing: the rule never consults session bindings.                                                                                                                            |
| ACP child                                                                                                                                                                        | Unchanged and unreachable: the ACP child receives no core OpenClaw tool surface (acpx may inject MCP bridges, and the bundled core bridge serves only `cron`/`openclaw`, never the goal tools). No config switch can expose it. |

The refusal text:

```text
goal_wait is not available in this run: this run cannot take the wait wake (only a top-level conversation turn on the session that owns the goal may wait; cron runs and every spawned subagent session are refused). Do not wait here - report the external condition to the session that owns the goal; that session can wait.
```

Reachability needs three facts to agree; the factory switch gating already existed
on the base, and this change added the other two: `goal_wait` must be in the
`agents` catalog section facts (it carries the shared `coding` profile, exactly
like `update_goal`), and the sandbox default allowlist must admit it. Factory and
handler read the _same_ config: the tool is built from the run's own resolved config,
and a run that carries no resolved config of its own advertises no `goal_wait` at
all - the factory never advertises a tool that the handler would then refuse.

With the switch off a stored wait stays inert even when a timer was armed while it
was on: the timer resolves the switch when it fires
(`resolveGoalWaitRuntimeSwitch`), never at arm time.

### Wake path (repaired) and remaining gaps

Two measured defects used to close the wake path for _every_ session, not only for
spawned runs: the armed timer inherited the invocation that armed it (the
dispatcher then rejected the wake once that invocation ended), and
`reconcileGoalWait` cleared the stored wait before its wake was durably accepted.
Both are repaired:

1. **Invocation-independent arming.** `armGoalWaitTimer`
   (`src/auto-reply/reply/goal-wait.ts`) creates the timeout inside
   `withoutGatewayToolCallerIdentity`, so the callback carries no arming-invocation
   caller identity; the reconciliation itself runs through
   `runWithGatewayDetachedWorkAdmission` so it is Gateway-owned detached work and a
   late callback cannot cancel a newer arm.
2. **Accept before clear, one path for every producer.** `deliverGoalWaitWake`
   (`src/auto-reply/reply/goal-wait.ts`) is the single handoff: the arming timer,
   the end-of-turn gate (`enqueueGoalContinuation`) and the startup scan all call
   it, so a due wait is never cleared by the gate before its wake was accepted and
   never becomes an ordinary continuation nudge. It enqueues the wake first and
   awaits the session-event receipt's `accepted`; only a confirmed acceptance clears
   the wait, with a conditional clear that also binds the session incarnation
   (`clearSessionGoalWait(..., expectedSessionId)`). A rejected or undeliverable
   wake leaves the wait stored and re-arms a bounded retry. The wake carries a
   versioned wait identity as its `sourceTurnId`
   (`buildGoalWaitWakeIdentity`), so a repeated discovery collapses onto the same
   durable input instead of a second turn.

Remaining, named gaps (not covered by the statement above):

- **Invocation-shaped eligibility.** The `goal_wait` refusal still classifies by
  session-key shape (`isCronRunSessionKey`, `isSubagentEnvelopeSession`). An
  in-session automation that runs under its conversation's own key is therefore
  not yet distinguished; classifying from the admitted run's facts is open.
- **Startup pass does not deliver a due wake (measured 2026-12-12).** On the
  isolated Gateway a wait whose deadline passes across a restart survives (the goal
  stays active and the wait is still stored) but the startup maintenance pass
  produces no wake turn; a direct `reconcileGoalWait` immediately afterwards returns
  `woke`, so the wake path itself is sound and the startup scan is the open gap.
- **Switch off -> on repair.** A wait whose timer expired while the switch was off
  is repaired only by the next turn or restart; running just the goal-wait part of
  startup reconciliation on an applied `false -> true` edge is open.
- **Crash after durable input commit, before clear.** The wait and the committed
  input both survive and the input owner's restart recovery re-admits the row; the
  timer path proves acceptance, not a process crash at that exact instant.

Spawned-session waits stay closed: only a top-level session that owns the goal may
wait.

## Non-goals

Condition scripts/watchers (`expect` is text only), replacing cron/standing orders, and any behavior change for goals while the switch is off.
