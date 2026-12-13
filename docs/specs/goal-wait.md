# ADR: `goal_wait` — an explicit, durable wait for session goals (fork, opt-in)

Status: proposed · Scope: fork `OpenClaw-Pro`, branch `feat/goal-wait-subagents` (PR #88, base `pro/main`) · Default: off (`agents.defaults.experimental.goalWait`)

## Context (measured on this line)

- The goal loop advances only at turn end: `enqueueGoalContinuation` is called from the agent result path and the follow-up runner. There is no timer and no scanner for goals; the pending nudge lives in the in-process follow-up queue, nothing about it is persisted.
- Heartbeat, cron/system-event and exec-completion wakes do not resume a goal turn; a saved active goal does not restart work after a shutdown (see docs/tools/goal.md, "Automatic continuation").
- Result: an agent that must wait for an external condition either spins (burns tokens) or stalls silently (upstream failure class openclaw/openclaw#204319).

## Decision

Add a model-facing tool `goal_wait` together with a persisted wait state on the session goal, and make the goal continuation gate wait-aware. Waiting is explicit, visible, budgeted and durable. A repeated discovery of the same wait never starts a second turn **while the process lives**; across a restart the collapse onto the already-accepted input is **refused, not guaranteed** (see "Remaining, named gaps").

### Semantics (normative)

1. **Input**: exactly one of `until` (ISO-8601 with UTC offset) or `seconds` (positive integer, <= 86400); `reason` (required, 1..200 chars, no newlines); optional `max_wait` (duration like "4h"; when given it **replaces** the configured default ceiling, otherwise the default applies — the wait is clamped to that ceiling; hard cap 24h); optional `expect` (free text <= 200 chars, the condition being awaited, echoed in the wake prompt).
2. **Effect**: goal status stays `active`, objective and revision unchanged; the goal gains `wait = { untilMs, reason, expect?, kind: "until"|"duration", setAtMs, waitCount, totalWaitMs }` plus the goal-level counters `waitCount`/`totalWaitMs` of the current automation window, written through the existing goal write path so it survives restarts (goals are session state in the store). Both counter fields are optional in `SessionGoalSchema` so goals and goal-operation receipts persisted before this feature stay readable; absent counters count as `0`.
3. **Suppression**: while the wait has not expired and the switch is on, the goal continuation gate must not enqueue a continuation turn for that goal, and that must not be recorded as a failure/stall outcome.
4. **One wake per wait**: when the wait has expired, the due wait is handed to the one durable handoff that enqueues one continuation turn with the wait-aware prompt (5); a refused or undeliverable wake stays stored and is retried (bounded) instead of being counted as delivered, and a wait the store no longer holds (cleared, or replaced by a newer one) produces no wake from a pass that only observed the old one. The wake is accepted **first** and the wait is cleared only afterwards, with a conditional clear bound to the observed incarnation, goal and timestamps. Reconciliation is idempotent **within one process run**: a second pass either finds the wait still stored (the wake never landed - retry) or finds the wait already cleared (the accepted input owns the wake). Only an **active** goal with a due wait is ever delivered; a non-active goal (`budget_limited`, `paused`, `usage_limited`, `complete`, `blocked`) is never woken whatever wait it still carries - the stored wait is left for an explicit resume to clear. The cross-restart replay case is **bounded, not proven**: a replay of a wait whose input was already accepted but not yet cleared is refused by the pending-input owner with "Pending input idempotency key conflicts with the accepted input"; see "Remaining, named gaps".
5. **Wake prompt**: objective verbatim + "You waited on purpose via goal_wait (reason: ..., expected: ...); this is not a stall. Check whether the awaited condition holds now and finish the remaining work. Call goal_wait again only for a NEW reason with new evidence; waits are counted and budgeted." + the existing completion/verification requirement.
6. **Cancellation**: a user turn admitted _after_ the wait was armed clears the wait and cancels the armed wake (the turn that armed the wait and the internal wake turn do not); `update_goal complete|blocked`, an operator `/goal pause|complete|block` and `/goal resume` clear it (every explicit status write deletes `wait`). A plain `/goal` **status query** only reads and leaves a pending wait standing. The accounting-driven limited state `budget_limited` is stamped by token accounting, not by a status write; `usage_limited` is reserved and no code path stamps it yet. Neither clears a stored wait itself; a wait never revives a non-active goal, so such a goal is simply never woken (see the reconciliation rule below) and `/goal resume` is what clears the leftover wait. `/goal resume` clears a pending wait unconditionally, but it resets `waitCount`/`totalWaitMs` only when it starts a fresh automation window - resuming from a non-active status or clearing an attention marker. An active goal without an attention marker keeps its counters (raw: `{"before":1,"after":1,"totalWaitMs":120000,"waitCleared":true}`).
7. **Budget / anti-chain**: `waitCount` (per wait) and `totalWaitMs` (sum) live on the goal and are returned by `get_goal`. Defaults: `maxWaitCount: 3`, `maxTotalWaitMs: 12h`. Beyond a count/time limit the tool fails loudly (error names the limit), no wait is stored, and the goal gets the existing one-time attention marker (`kind: "wait-budget"`). The refusal does **not** itself enqueue an immediate wake: the marker is surfaced on the next turn, where the budget-exhausted wake prompt says "make progress, do not wait". A `same-reason` refusal (a wait whose `reason` equals the immediately preceding wait's reason, no chained wait without new evidence) stores no wait either but stamps **no** budget marker.
8. **Durable wake (restart)**: the persisted goal is the anchor. While the process runs, one in-process timer **per session key** targets that session's due wait (at most one wait exists per goal at a time; the timer is only a projection of the stored wait - see "Timer: strictly derived from the stored wait" below); after a restart (or when the deadline was missed) a reconciliation pass finds due waits and enqueues one continuation through the same follow-up queue (queue custody unchanged, no second scheduler). The timer is created outside the arming invocation's caller identity and its reconciliation runs as Gateway-owned detached work, so a wake is not rejected when the run that armed the wait has ended.

The guarantee is **at-least-once discovery, one durable input per wake, and at most one independently admitted wake per wait identity - within one process run**. Discovery may repeat (timer, turn gate, startup scan); acceptance is one durable input, keyed by a versioned identity of `(agent, canonical session key, incarnation, goal, setAtMs, untilMs)`; a wake needs one admitted turn. A restart replay of that identity is **not** guaranteed to collapse: the handoff mints a fresh run id for the same input id and the pending-input owner refuses it (see "Remaining, named gaps"). Reconciliation runs at gateway startup (one scan per admitted session store, `reconcileGoalWaitsForStore` in `src/auto-reply/reply/goal-wait-startup.ts`, wired into `runGatewaySessionStartupMaintenance`) and on every admitted turn that reaches the continuation gate. 9. **Failure**: if the wait cannot be persisted, `goal_wait` fails loudly (never a silent no-op). A refused arm is logged (`log.warn` with the session key, the arm's instance and the instance the store held) and nothing is surfaced to the model; a reconciliation that throws is logged the same way and left to the next pass. The stored wait stays the anchor in both cases. Only a persistence failure is a visible tool error. 10. **Audit / visibility**: `goal_changed` session-state event on set and clear (existing recorder, summary `goal waiting until <ISO>` / `goal wait cleared`), `get_goal` returns `wait`, and the operator surfaces show "waiting until X — reason" plus "waited: Nx / total". The wait text never carries the objective.

### Config

`agents.defaults.experimental.goalWait` (boolean, default **false**) gates whether a run's agent-facing tool surface advertises `goal_wait` (same pattern as the existing `verify_completion` opt-in in goal-tools.ts) and the gate behavior. The static Gateway inventory (`tools.catalog`, built from static core tool sections) still lists the `goal_wait` label/description/profile while the switch is off - the switch removes the tool from the _agent's advertised_ surface, not from that static inventory. With the switch off a stored `wait` is inert: no suppression, no wake, nothing changes for existing goals.

## Touched surfaces (verify each on this base)

| Surface                                                             | Change                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/agents/tools/goal-tools.ts`                                    | new `goal_wait` tool builder, advertised on the run's agent-facing surface only with the switch on            |
| goal tool registration / descriptor / tool catalog                  | register next to the existing goal tools (name the exact file on this line)                                   |
| `packages/gateway-protocol/src/schema/sessions-goal.ts`             | optional `wait` shape, goal-level wait counters, attention kind                                               |
| config schema (experimental flags owner)                            | `goalWait`                                                                                                    |
| `src/config/sessions/goals.ts` + goal transitions                   | persist/clear `wait`; clear on complete/blocked/pause/resume                                                  |
| `src/auto-reply/reply/goal-continuation.ts`                         | wait-aware eligibility (3), prompt (5), one-wake (4)                                                          |
| `src/auto-reply/reply/agent-runner-result.ts`, `followup-runner.ts` | call sites stay; wait logic lives in the coordinator, no duplicate owner                                      |
| new `src/auto-reply/reply/goal-wait.ts`                             | wait state, wake prompt, process timer + reconciliation pass                                                  |
| new `src/auto-reply/reply/goal-wait-startup.ts`                     | startup scan of a store's persisted waits (re-arm / wake), the admitted-store list and the off -> on repair   |
| new `src/agents/goal-wait-invocation.ts`                            | host classification of the run for `goal_wait` eligibility (fail-closed)                                      |
| `src/agents/embedded-agent-runner/run/attempt-tool-prepare.ts`      | resolves that classification once per attempt from host-authored facts                                        |
| `src/gateway/server-startup-plugins.ts`                             | records the admitted stores and passes the applied switch into the session maintenance phase                  |
| `src/gateway/server-startup-session-migration.ts`                   | calls the startup scan per admitted store when the switch is on                                               |
| `src/auto-reply/reply/queue/state.ts`                               | unchanged (wake uses the existing queue)                                                                      |
| `docs/tools/goal.md`, `docs/specs/goal-wait.md`                     | new section / this ADR                                                                                        |
| tests                                                               | goal tools, goal continuation (wait suppression/cancel), wait unit tests, startup restart reconciliation test |

## Regression guard

Switch off by default and inert when off; the tool schema is built statically from config (prompt-prefix stability must stay green); no new owner beside the follow-up queue; the existing goal, goal-operation receipt and verification suites stay green with the switch off (`goals-operations.test.ts`), and `pnpm tsgo:core` stays green.

## Waits in spawned runs (implemented rule)

A wait belongs to an **eligible invocation** on the session that owns the goal.
The tool applies that rule at call time, after the switch check, and refuses every
other run before it writes state: no wait, no timer, no wait budget.

Eligibility is the host's classification of the admitted run, resolved once per
attempt in `src/agents/embedded-agent-runner/run/attempt-tool-prepare.ts` by
`classifyGoalWaitInvocation` (`src/agents/goal-wait-invocation.ts`) from
host-authored facts only - the scheduler's ingress admission
(`admittedRunContext.admissionSource`), the embedded run trigger, spawn
provenance, the operator start grant (`operator.cron`) and the run registry's
scheduled-origin flag. Only `conversation` is eligible. Session-key shape
(`isCronRunSessionKey` and `isSubagentEnvelopeSession`, with the same
session-entry read `src/auto-reply/reply/session-event-target.ts` uses) is kept
as an independent second gate, so a misclassified adapter cannot widen the tool.
The classification is fail-closed: an adapter that supplies no trustworthy
invocation facts is `unclassified` and is refused.

| Run                                                                                                                               | `goal_wait`                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top-level conversation turn on the session that owns an active goal                                                               | Allowed.                                                                                                                                                                                                                        |
| Scheduler admission (`admissionSource` `operator-schedule` or `requester-schedule`)                                               | Refused: `code: "goal-wait-unwakeable-run"`, no wait stored, no timer armed.                                                                                                                                                    |
| Scheduled-origin successor (run-registry `sessionEventScheduledOrigin`)                                                           | Refused, same code, same no-op.                                                                                                                                                                                                 |
| Cron envelope - a cron-run key **or** an in-session automation running under its conversation's own key                           | Refused, same code, same no-op. Key shape alone cannot decide this; the classification does.                                                                                                                                    |
| Every spawned run, including a visible spawn (dashboard key with stored spawn lineage) and a child with an active session binding | Refused, same code, same no-op. A binding changes nothing: the rule never consults session bindings.                                                                                                                            |
| A run the host cannot classify (an adapter without trustworthy invocation facts)                                                  | Refused, same code, same no-op.                                                                                                                                                                                                 |
| A normal goal wake turn (an unscheduled session event)                                                                            | Remains eligible to request a genuinely new wait.                                                                                                                                                                               |
| ACP child                                                                                                                         | Unchanged and unreachable: the ACP child receives no core OpenClaw tool surface (acpx may inject MCP bridges, and the bundled core bridge serves only `cron`/`openclaw`, never the goal tools). No config switch can expose it. |

The refusal text:

```text
goal_wait requires an eligible invocation: only a top-level conversation turn on the session that owns the goal may wait. Scheduler admissions, cron runs, scheduled-origin successors and every spawned subagent run are not eligible, and neither is a run the host cannot classify. Do not wait here - report the external condition to the session that owns the goal; that session can wait.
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
   wake leaves the wait stored and re-arms a bounded retry, and only while the store
   still holds that same wait instance - a newer wait owns its own deadline and a
   cleared one needs no retry. The wake carries a
   versioned wait identity as its `sourceTurnId`
   (`buildGoalWaitWakeIdentity`). Within one process run a repeated discovery
   therefore either finds the wait still stored or already cleared, so it never
   starts a second turn. The cross-restart collapse is **not** guaranteed: a replay
   of the same identity mints a fresh run id and the pending-input owner refuses it
   ("Pending input idempotency key conflicts with the accepted input").

## Timer: strictly derived from the stored wait (implemented this round)

The timer is not a second state, it is a _projection_ of the persisted wait. The four
rules the code implements (`armGoalWaitTimer`, `projectGoalWaitTimer`,
`readStoredGoalWait` in `src/auto-reply/reply/goal-wait.ts`):

1. The persisted wait is the truth. The process timer only spares the next turn from
   noticing the deadline first; a lost, refused or never-armed timer delays the wake
   until the next reconciliation pass, it never loses the wait.
2. Every arm names the wait instance it belongs to _and_ the instance the store held
   when the caller last looked. An arm whose instance is not the stored wait may
   neither set the slot nor block it: it is refused and only ever releases a standing
   entry that is not the stored wait. An arm whose instance _is_ the stored wait
   replaces the entry unconditionally, whatever stood there before.
3. A cancel or a retry only touches the entry that belongs to its own instance
   (`cancelGoalWaitTimer(sessionKey, { setAtMs })`), so a superseded pass never tears
   down a newer wait's deadline.
4. No path leaves a foreign entry standing that could block a later wait's arm.

The identity claim is a proof obligation: it must be read from the store after the
caller's last await. The two arm sites that sit behind an await - reconciliation's
re-arm and the bounded retry - therefore re-read the store immediately before they
touch the slot; the tool's write path names the identity of the write that just
committed, with no await in between. The retry is the one entry whose deadline is
deliberately not the stored one (it re-runs the handoff soon instead of waiting for a
deadline that already passed), so it arms only while the store still holds the
instance that pass observed.

**Measured defect (round-3 review, injected read delay).** A waited 600 s; the read
response of the older reconciliation was held until `/goal resume` had dropped A and a
newer `goal_wait` B had armed its own 1 s deadline; the older pass then put A's
deadline back into the slot - B was 287 ms overdue, still stored and had **zero**
wakes, and the wrong deadline sat 598 875 ms behind B's. The probe is reproduced
in-process in `src/auto-reply/reply/goal-wait.test.ts` ("keeps a newer wait's deadline
when an older pass's store read lands after a resume and a re-arm"): red against the
previous arm logic (A's 600 s deadline back in the slot), green against the projection.

## Startup reconciliation and the switch (implemented this round)

- **A persisted wait is reconciled at startup.** `runGatewayPostReadyStartupMaintenance`
  passes the applied switch value into `runGatewaySessionStartupMaintenance`, whose
  session phase runs the goal-wait reconciliation per admitted store
  (`reconcileGoalWaitsForStore`): a still-pending wait is re-armed and a due one goes
  through the same accept-then-clear handoff the timer uses - no second path, no
  second scheduler - and a repeat pass adds nothing because the wait is already
  delivered and cleared.
  Measured on the isolated Gateway: the persisted wait survives the restart and is
  delivered exactly once afterwards (one wake turn, one input identity, the stored
  wait disappears only after that input was accepted), and a repeat pass adds
  nothing. The test does **not** isolate the delivering producer: it neither
  exercises a deadline that is already past when the scan runs, nor binds the wake
  to the scan's due branch (a still-pending wait is re-armed and its timer
  delivers), so the delivering path remains attributed to the code, not to the test.
- **The switch has one owner: the applied runtime configuration.** While it is off a
  stored wait is inert and nothing polls. The startup phase records the admitted
  stores, so the applied `false -> true` edge in `startManagedGatewayConfigReloader`
  can run **only** the goal-wait portion of startup reconciliation over those stores -
  re-arming a future wait and delivering an overdue one - without a restart and
  without fresh chat traffic. The edge is read from the applied value, so no other
  code path owns the switch.

Remaining, named gaps (not covered by the guarantee above):

- **Crash after durable input commit, before clear - the replay is bounded, not
  proven.** The wait and the committed input both survive, but the wake handoff
  mints a **fresh occurrence id as the run id** for the same wake identity (the
  `sourceTurnId`/`input_id` stay stable, the run id does not), and the pending-input
  owner rejects the same input id when it arrives with a different run id ("Pending
  input idempotency key conflicts with the accepted input",
  `src/config/sessions/session-accessor.pending-inputs.ts`). A restart that re-reads
  the store and replays the same wait identity therefore can **fail** instead of
  cleanly collapsing onto the committed input. Proven by execution: discovery and
  accept-then-clear within one process, and a restart that re-reads the store
  **after** the wait was cleared (no second wake). Not proven: a process death
  between durable acceptance and the clear followed by a replay with a new run id;
  the restart recovery also recognises only an internal owed type of `exec`
  (`src/gateway/queued-chat-inputs.ts`), so a lost ack between clear and model start
  is not exercised either. No test injects a process death at that instant: the
  Gateway test fixture has no fault-injection seam for it.
- **The goal-wait wake is not an exactly-once external model execution.** SQLite
  cannot establish that across an ambiguous provider response; the guarantee is
  at-least-once discovery, one durable input per wake, and at most one
  independently admitted wake per wait identity - within one process run.

Spawned, scheduled and cron-originated waits stay closed: only an eligible
conversation turn on the top-level session that owns the goal may wait (see
"Waits in spawned runs" above).

## Non-goals

Condition scripts/watchers (`expect` is text only), replacing cron/standing orders, and any behavior change for goals while the switch is off.
