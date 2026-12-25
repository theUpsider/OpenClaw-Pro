# Agent Runtime And Tests

## Guardrails

- Describe enabled capabilities, next actions and optional feature discovery without extra turns. Derive references from enabled tools. Drop stale arguments.
- Test performance: [openclaw-test-performance](../../.agents/skills/openclaw-test-performance/SKILL.md).
- Test schemas, capabilities, routing and discovery with light typed public artifacts, not direct plugin imports or cold runtimes. Isolate expensive bootstrap and runners while preserving runtime fallbacks.
- Spawn/session/requester-origin normalization: deterministic, runtime-free; test channel-prefix parsing. Channel descriptors: [channels](../channels/AGENTS.md).
- Model/tool selection: [availability and selection](../plugins/AGENTS.md#availability-and-selection).
- Moving slow integration coverage: preserve + test exact production composition in named helper.
- Module mocks: pass the real module through or annotate `// mock-isolation:` (`check:test-mock-exports`); reset only mutated state.
- Append transcript messages only through awaited `SessionManager.appendMessageAsync`; it assigns `parentId` and persists. Never write transcript rows directly.

## Client Capability Scope

- List attached tools from recorded session operator capabilities, not turn or host flags. Execute with current client authority and verify the live recipient ([capabilities](../../docs/gateway/protocol/handshake.md#client-capabilities)). Portable backend artifacts need no display client.
- Cache by connection/session. Share only stable provider metadata. Test selection changes with two distinct clients on one backend.

## Run Authority

- After runtime selection, reuse one [admission](../gateway/AGENTS.md#operator-admission) across turn retries and fallbacks. Lifecycle `finally` closes every exit, including unsupported recovery.
- Bind exact authority to harness capabilities, tool binding, preparation, execution, hooks and approvals. Retained handles reject calls after closure, replacement, release, abort, claim loss or rotation. Active calls may finish unless signaled to abort.
- One resolver must run listed models across turns, `/model`, spawn, isolated/utility calls, `agent --local` and `sessions.create`, except [outdated Codex](../plugins/AGENTS.md#model-listing).
- Use the signed-in runtime and credential. Never silently switch runtime or API billing. Allow documented fallbacks only. Core asks for native consent once at setup. Chats, approvals and subagents honor it.

## Source Reply Completion

- `agent-run-terminal-reply.ts` owns terminal reply preparation and `meta.terminalReply`; every terminal producer publishes the fact and full prepared payloads. `isSilentReplyText(text)` in `auto-reply/tokens.ts` recognizes only a whole final that trims to `NO_REPLY`, ignoring casing. Terminal preparation also treats a reply as silent when the text after its last closing reasoning tag is exactly the token and the reasoning reducer (`stripReasoningTagsFromMarkdown`) leaves only that token; this fallback without a final tag is terminal-only. Terminal preparation, streaming, and stored history recognize the exact token or one leading control line inside `<final>` after optional inline reasoning. Producer preparation strips one leading `NO_REPLY\n`, or a standalone trailing `NO_REPLY` line, ignoring casing, and preserves the remaining answer as visible text. The leading form takes precedence; do not reclassify its suffix. Delivery, channels, and UI consume prepared output and recorded facts, never reparse text. Stored assistant readers honor display/phase/endTurn/final-source-mirror facts before the exact check on the authored answer; never classify user text. `resolveCommandReplyExpectation` owns result-required internal sessions. Empty finals still recover; silence does not clear failures, prove delivery, or cancel pending work. `reply-completion.ts` owns completion reconciliation; callers consume its recorded result. It also owns which surface hears about a silent turn: `shouldDeliverSilentTurnNotice` + `createSilentTurnNotice()` show a status-only finished-turn marker for authored silence on WebChat, dashboard and direct surfaces; Board, Collector, Subagent, Cron and unaddressed groups stay silent. `agents.defaults.silentTurnNotice: "off"` (or `surfaces.<id>.silentTurnNotice`) disables the marker and the matching prompt status-line request; missing-answer recovery is unchanged.
- Delivery completion remains host-owned: settled, complete, non-dry-run current-source delivery. Terminal reaction: explicit `final: true` + nonempty addition to current channel/account/conversation/message. Acknowledgments, progress/removal/empty reactions, wrong targets, failures, partial delivery, no-ops, dry runs are not delivery proof; explicit silence does not depend on delivery proof.
- A `final: false` text send stays progress. Keep the send for duplicate suppression, not as proof of a final reply.
