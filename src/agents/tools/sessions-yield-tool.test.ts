import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  captureAgent,
  makeCall,
  makeTool,
  toolResultMessages,
} from "../../../packages/agent-core/src/agent-loop.test-support.js";
import { attachInternalToolExecutionPreparer } from "../../../packages/agent-core/src/internal-hooks.js";
import { runWithAgentToolExecutionContext } from "../../../packages/agent-core/src/tool-execution-context.js";
import { TOOL_REPEAT_LIMIT_CODE } from "../../../packages/agent-core/src/tool-repeat-guard.js";
import { createDeferred, withTestTimeout } from "../../../test/helpers/promise.js";
import {
  claimSteeredUserInputAcknowledgmentGate,
  noteReplyOperationSourceReply,
  noteReplyOperationSteeredUserInput,
} from "../../sessions/reply-operation-steered-input.js";
import { createRequesterAcknowledgmentGate } from "../openclaw-tools.requester-yield.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { isToolResultError } from "../tool-result-error.js";
import {
  createSessionsYieldTool,
  isResumingAlreadyPendingSessionsYieldResult,
} from "./sessions-yield-tool.js";

function setup(options: Parameters<typeof createSessionsYieldTool>[0]) {
  const onYield = vi.fn();
  const tool = createSessionsYieldTool({ sessionId: "test-session", onYield, ...options });
  return { onYield, tool, execute: (args = {}) => tool.execute("call-1", args) };
}

describe("sessions_yield tool", () => {
  it("defers without error or yielding when earlier async results are unobserved", async () => {
    const claimYield = vi.fn(() => true);
    const { onYield, tool } = setup({ claimYield });
    const result = await runWithAgentToolExecutionContext(
      {
        assistantMessage: makeAgentAssistantMessage({
          content: [],
          api: "test-api",
          provider: "test-provider",
          stopReason: "toolUse",
        }),
        toolCall: { type: "toolCall", id: "call-1", name: "sessions_yield", arguments: {} },
        hasUnobservedAsyncToolResults: true,
      },
      () => tool.execute("call-1", {}),
    );

    expect(result.details).toMatchObject({ status: "deferred" });
    expect(isToolResultError(result)).toBe(false);
    expect(claimYield).not.toHaveBeenCalled();
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    { name: "no session context", options: { sessionId: undefined }, error: "No session context" },
    {
      name: "no callback",
      options: { onYield: undefined },
      error: "Yield not supported in this context",
    },
    {
      name: "a rejected claim",
      options: { claimYield: () => ({ error: "Yield unsupported for this session kind" }) },
      error: "Yield unsupported for this session kind",
    },
  ])("returns the specific error for $name without yielding", async ({ options, error }) => {
    const { onYield, execute } = setup(options);
    expect((await execute()).details).toMatchObject({ status: "error", error });
    expect(onYield).not.toHaveBeenCalled();
  });

  it("keeps continuation context private with an acknowledgment", async () => {
    const acknowledgment = "Research started; results will follow.";
    const message = "SYNTHETIC_PRIVATE_CONTINUATION_MARKER";
    const { onYield, execute } = setup({ claimYield: () => true });
    const result = await execute({ message, acknowledgment });

    expect(result.details).toEqual({
      status: "yielded",
      acknowledgment,
    });
    expect(JSON.stringify(result)).not.toContain(message);
    expect(onYield).toHaveBeenCalledExactlyOnceWith(message, acknowledgment, undefined);
  });

  it("claims completion ownership before aborting the requester run", async () => {
    const order: string[] = [];
    const { execute } = setup({
      claimYield: () => {
        order.push("claim");
        return true;
      },
      onYield: () => {
        order.push("abort");
      },
    });

    await execute();

    expect(order).toEqual(["claim", "abort"]);
  });

  it("does not abort the requester when yield intent cannot persist", async () => {
    const failure = new Error("sqlite unavailable");
    const { onYield, execute } = setup({
      claimYield: () => {
        throw failure;
      },
    });

    await expect(execute()).rejects.toThrow(failure);
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "test-session", "Reply to the user now"],
    ["message", "root", "No active native task registered this message wait"],
  ] as const)(
    "keeps an ineligible turn active with intent %s",
    async (waitFor, sessionId, message) => {
      const { onYield, execute } = setup({ sessionId, claimYield: () => false });
      const result = await execute({ waitFor });
      expect(isToolResultError(result)).toBe(false);
      expect(result.details).toMatchObject({
        status: "nothing_pending",
        message: expect.stringContaining(message),
      });
      if (waitFor) {
        expect(JSON.stringify(result)).not.toContain("set waitFor");
      }
      expect(onYield).not.toHaveBeenCalled();
    },
  );

  it("reports children an earlier turn already waits for instead of the generic error", async () => {
    const pendingChildren = [
      {
        runId: "run-child",
        childSessionKey: "agent:main:dashboard:child",
        label: "Work session",
        startedAt: Date.UTC(2026, 8, 21, 2, 50, 52),
        state: "running" as const,
        wakeArmed: true,
      },
    ];
    const { onYield, execute } = setup({ claimYield: () => ({ pendingChildren }) });
    const result = await execute();

    expect(isToolResultError(result)).toBe(false);
    expect(result.details).toMatchObject({
      status: "already_pending",
      message:
        "An earlier turn of this session already yielded for 1 child session whose completion is still pending: Work session (agent:main:dashboard:child), running, started 2026-09-21T02:50:52.000Z. Their completion will arrive in this session as a later turn; do not re-spawn, re-send, or poll to wake them. This turn owns no new claim, so no yield is needed: end this turn normally.",
    });
    expect(result.details).toHaveProperty("pendingChildren", pendingChildren);
    expect(onYield).not.toHaveBeenCalled();
  });

  it("tells the model a paused child needs a continuation instead of promising completion", async () => {
    const { onYield, execute } = setup({
      claimYield: () => ({
        pendingChildren: [
          {
            runId: "run-paused",
            childSessionKey: "agent:main:subagent:worker",
            startedAt: Date.UTC(2026, 8, 21, 3, 0, 0),
            state: "paused" as const,
            wakeArmed: false,
          },
        ],
      }),
    });

    const result = await execute();
    expect(result.details).toMatchObject({
      status: "already_pending",
      message:
        "1 child session spawned by an earlier turn of this session is paused by its own sessions_yield and will not complete until an incoming continuation arrives: agent:main:subagent:worker, paused, started 2026-09-21T03:00:00.000Z. An authorized caller can send that continuation with sessions_send; owning a child does not grant that tool. Otherwise the work stays waiting. This turn owns no new claim, so no yield is needed: end this turn normally.",
    });
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    ["running", true, "yielded"],
    ["running", false, "already_pending"],
    ["paused", true, "already_pending"],
  ] as const)(
    "preserves a waiting acknowledgment only for an active armed completion (%s, %s)",
    async (state, wakeArmed, status) => {
      const pendingChildren = [
        { runId: "earlier-child", childSessionKey: "agent:helper:child", state, wakeArmed },
      ];
      const acknowledgment = "The existing task is still running; I will report its result.";
      const message = "PRIVATE_PENDING_WORK_CONTEXT";
      const { onYield, execute } = setup({ claimYield: () => ({ pendingChildren }) });

      const result = await execute({ message, acknowledgment });

      expect(result.details).toMatchObject({ status, pendingChildren });
      expect(JSON.stringify(result)).not.toContain(message);
      if (status === "yielded") {
        expect(result.details).toHaveProperty("acknowledgment", acknowledgment);
        expect(onYield).toHaveBeenCalledExactlyOnceWith(message, acknowledgment, undefined);
      } else {
        expect(onYield).not.toHaveBeenCalled();
      }
    },
  );

  it("reports when waitFor was not applied because the turn yielded for its own children", async () => {
    const { tool } = setup({ sessionId: "runner-session", claimYield: () => true });
    const childWait = await tool.execute("child-wait", { waitFor: "message" });
    expect(childWait.details).toEqual({
      status: "yielded",
      note: 'waitFor: "message" was not applied: this turn yielded for its own pending child completions or background commands, which resume this session. Omit waitFor when yielding for them.',
    });
    expect((await tool.execute("plain", {})).details).toEqual({ status: "yielded" });

    const paused = setup({
      sessionId: "runner-session",
      claimYield: () => ({ messageWaitRegistered: true }),
    });
    expect((await paused.tool.execute("message-wait", { waitFor: "message" })).details).toEqual({
      status: "yielded",
    });
    expect(paused.onYield).toHaveBeenCalledWith("Turn yielded.", undefined, true);
  });

  it("passes explicit message intent to its owner without treating private text as intent", async () => {
    const claimYield = vi.fn(() => true);
    const { onYield, tool } = setup({ sessionId: "child-session", claimYield });
    await tool.execute("private-text", { message: 'waitFor: "message"' });
    expect(claimYield).toHaveBeenLastCalledWith(undefined);
    await tool.execute("explicit-message", { waitFor: "message" });
    expect(claimYield).toHaveBeenLastCalledWith({ waitFor: "message" });
    const invalid = await tool.execute("invalid-intent", { waitFor: "anything" });
    expect(invalid.details).toMatchObject({ status: "error" });
    expect(claimYield).toHaveBeenCalledTimes(2);
    expect(onYield).toHaveBeenCalledTimes(2);
  });
});

describe("sessions_yield steered user input acknowledgment", () => {
  function setupSteered() {
    const operation = {};
    const claimYield = vi.fn(() => true);
    const harness = setup({
      claimYield,
      claimAcknowledgmentGate: () => claimSteeredUserInputAcknowledgmentGate(operation),
    });
    return { ...harness, claimYield, operation };
  }

  it("asks once for an acknowledgment before yielding over an unanswered steer", async () => {
    const { onYield, execute, claimYield, operation } = setupSteered();
    noteReplyOperationSteeredUserInput(operation);
    noteReplyOperationSteeredUserInput(operation);

    const first = await execute();
    expect(first.details).toMatchObject({ status: "acknowledgment_required" });
    expect(isToolResultError(first)).toBe(false);
    expect(claimYield).toHaveBeenCalledOnce();
    expect(onYield).not.toHaveBeenCalled();

    expect((await execute()).details).toMatchObject({ status: "yielded" });
    expect(claimYield).toHaveBeenCalledTimes(2);
    expect(onYield).toHaveBeenCalledOnce();
  });

  it("yields at once when the call carries an acknowledgment", async () => {
    const { onYield, execute, operation } = setupSteered();
    noteReplyOperationSteeredUserInput(operation);

    expect((await execute({ acknowledgment: "On it." })).details).toMatchObject({
      status: "yielded",
      acknowledgment: "On it.",
    });
    expect(onYield).toHaveBeenCalledOnce();
  });

  it("reaches the waiting-status floor when an earlier child is still running", async () => {
    const operation = {};
    noteReplyOperationSteeredUserInput(operation);
    const pendingChildren = [
      {
        runId: "worker",
        childSessionKey: "agent:main:subagent:worker",
        state: "running" as const,
        wakeArmed: true,
      },
    ];
    const claimYield = vi.fn(() => ({ pendingChildren }));
    const { execute, onYield } = setup({
      claimYield,
      claimAcknowledgmentGate: () => claimSteeredUserInputAcknowledgmentGate(operation),
    });

    expect((await execute()).details).toMatchObject({ status: "acknowledgment_required" });
    expect(onYield).not.toHaveBeenCalled();
    expect((await execute()).details).toMatchObject({ status: "yielded", pendingChildren });
    expect(onYield).toHaveBeenCalledOnce();
    expect(claimYield).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: "no steer", steer: false, replyAfter: false },
    { label: "a steer answered after it arrived", steer: true, replyAfter: true },
  ])("does not ask with $label", async ({ steer, replyAfter }) => {
    const { onYield, execute, operation } = setupSteered();
    if (steer) {
      noteReplyOperationSteeredUserInput(operation);
    }
    if (replyAfter) {
      noteReplyOperationSourceReply(operation);
    }

    expect((await execute()).details).toMatchObject({ status: "yielded" });
    expect(onYield).toHaveBeenCalledOnce();
  });

  it("still asks when the only reply came before the steer", async () => {
    const { execute, operation } = setupSteered();
    noteReplyOperationSourceReply(operation);
    noteReplyOperationSteeredUserInput(operation);

    expect((await execute()).details).toMatchObject({ status: "acknowledgment_required" });
  });

  it.each([
    { claim: false, status: "nothing_pending" },
    { claim: { error: "Unavailable" }, status: "error" },
    {
      claim: { exitedExecs: [{ text: "done", details: {}, acknowledge: vi.fn() }] },
      status: "exec_exited",
    },
    {
      claim: {
        pendingChildren: [
          {
            runId: "paused",
            childSessionKey: "agent:main:subagent:paused",
            state: "paused" as const,
            wakeArmed: false,
          },
        ],
      },
      status: "already_pending",
    },
  ])("preserves $status before asking for acknowledgment", async ({ claim, status }) => {
    const operation = {};
    noteReplyOperationSteeredUserInput(operation);
    const claimYield = vi.fn(() => claim);
    const claimAcknowledgmentGate = vi.fn(() => claimSteeredUserInputAcknowledgmentGate(operation));
    const { execute, onYield } = setup({ claimYield, claimAcknowledgmentGate });

    expect((await execute()).details).toMatchObject({ status });
    expect(claimYield).toHaveBeenCalledOnce();
    expect(claimAcknowledgmentGate).not.toHaveBeenCalled();
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    { label: "a subagent", requesterSessionKey: "agent:main:subagent:worker" },
    { label: "a cron run", requesterSessionKey: "agent:main:cron:nightly" },
    { label: "a turn without a run id", requesterSessionKey: "agent:main:main", noRunId: true },
    {
      label: "a swarm collector",
      requesterSessionKey: "agent:main:main",
      swarmCollector: true,
    },
  ])("never gates $label", ({ requesterSessionKey, noRunId, swarmCollector }) => {
    expect(
      createRequesterAcknowledgmentGate({
        requesterSessionKey,
        requesterTurnRunId: noRunId ? undefined : "run-1",
        swarmCollector,
      }),
    ).toBeUndefined();
  });

  it("gates an interactive requester turn", () => {
    expect(
      createRequesterAcknowledgmentGate({
        requesterSessionKey: "agent:main:telegram:group:1:topic:1",
        requesterTurnRunId: "run-1",
      }),
    ).toBeTypeOf("function");
  });
});

describe("isResumingAlreadyPendingSessionsYieldResult", () => {
  const result = (status: string, children: unknown[]) => ({
    content: [],
    details: { status, pendingChildren: children },
  });
  const child = (state: string, wakeArmed: boolean) => ({
    runId: "earlier-child",
    childSessionKey: "agent:main:subagent:child",
    state,
    wakeArmed,
  });

  it.each([
    ["an active armed child", [child("running", true)], true],
    ["an armed child among paused ones", [child("paused", false), child("completing", true)], true],
    ["only an unarmed child", [child("running", false)], false],
    ["only a paused child", [child("paused", true)], false],
    ["no children", [], false],
  ])("requires a child that wakes the session: %s", (_name, children, expected) => {
    expect(
      isResumingAlreadyPendingSessionsYieldResult(
        "sessions_yield",
        result("already_pending", children),
      ),
    ).toBe(expected);
  });

  it("ignores other statuses and tools", () => {
    const armed = [child("running", true)];
    expect(
      isResumingAlreadyPendingSessionsYieldResult("sessions_yield", result("yielded", armed)),
    ).toBe(false);
    expect(
      isResumingAlreadyPendingSessionsYieldResult("message", result("already_pending", armed)),
    ).toBe(false);
  });
});

describe("sessions_yield under the tool repeat guard", () => {
  const answer = [{ type: "text" as const, text: "done" }];
  const nothingPendingYield = (index: number) => [
    { ...makeCall("sessions_yield", `yield-${index}`), arguments: { waitFor: "message" } },
  ];

  it.each([
    { status: "nothing_pending", batched: false, executed: 19 },
    { status: "nothing_pending", batched: true, executed: 0 },
    { status: "already_pending", batched: false, executed: 19 },
    { status: "already_pending", batched: true, executed: 0 },
  ])("bounds $status yields (batched: $batched)", async ({ status, batched, executed }) => {
    const claims = vi.fn(() =>
      status === "nothing_pending"
        ? false
        : {
            pendingChildren: [
              {
                runId: "earlier-child",
                childSessionKey: "agent:main:subagent:child",
                state: "running" as const,
                wakeArmed: true,
              },
            ],
          },
    );
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const calls = Array.from({ length: 25 }, (_, index) => nothingPendingYield(index));
    const { agent, events } = captureAgent([tool], {}, [
      ...(batched ? [calls.flat()] : calls),
      answer,
    ]);

    await agent.prompt("start");

    // Batch preflight blocks every matching call once that batch reaches the limit.
    expect(claims).toHaveBeenCalledTimes(executed);
    expect(onYield).not.toHaveBeenCalled();
    const results = toolResultMessages(events);
    expect(results).toHaveLength(batched ? 25 : 20);
    for (const result of results.slice(0, executed)) {
      expect(result).toMatchObject({ details: { status } });
    }
    for (const result of results.slice(executed)) {
      expect(result).toMatchObject({
        details: { status: "blocked", deniedReason: TOOL_REPEAT_LIMIT_CODE, count: 20 },
      });
    }
    expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: TOOL_REPEAT_LIMIT_CODE });
  });

  it("claims a child spawned earlier in the same tool batch", async () => {
    let registered = false;
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
        registered = true;
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const claims = vi.fn(() => registered);
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent } = captureAgent([spawn, tool], {}, [
      [
        makeCall("sessions_spawn", "spawn-1"),
        { ...makeCall("sessions_yield", "yield-1"), arguments: {} },
      ],
      answer,
    ]);

    await agent.prompt("start");

    expect(onYield).toHaveBeenCalledOnce();
  });

  it("waits to claim a child spawned later in the same tool batch when yield starts first", async () => {
    const spawnProgress: string[] = [];
    const claimSnapshots: Array<{ registered: boolean; spawnFinished: boolean }> = [];
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        spawnProgress.push("started");
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
        spawnProgress.push("finished");
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const claims = vi.fn(() => {
      const spawnFinished = spawnProgress.includes("finished");
      claimSnapshots.push({ registered: spawnFinished, spawnFinished });
      return spawnFinished;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent([spawn, tool], {}, [
      [
        { ...makeCall("sessions_yield", "yield-first"), arguments: {} },
        makeCall("sessions_spawn", "spawn-later"),
      ],
      answer,
    ]);

    await agent.prompt("start");

    expect(claims).toHaveBeenCalledOnce();
    expect(claimSnapshots).toEqual([{ registered: true, spawnFinished: true }]);
    expect(onYield).toHaveBeenCalledOnce();
    expect(toolResultMessages(events)).toContainEqual(
      expect.objectContaining({
        toolCallId: "yield-first",
        details: { status: "yielded" },
      }),
    );
  });

  it("waits for every sibling spawn before claiming", async () => {
    const finished = new Set<string>();
    const claimSnapshots: string[][] = [];
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async (toolCallId: string) => {
        await new Promise((resolve) => {
          setTimeout(resolve, toolCallId === "spawn-slow" ? 30 : 5);
        });
        finished.add(toolCallId);
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const claims = vi.fn(() => {
      claimSnapshots.push([...finished].toSorted());
      return finished.size === 2;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent } = captureAgent([spawn, tool], {}, [
      [
        { ...makeCall("sessions_yield", "yield-first"), arguments: {} },
        makeCall("sessions_spawn", "spawn-slow"),
        makeCall("sessions_spawn", "spawn-fast"),
      ],
      answer,
    ]);

    await agent.prompt("start");

    expect(claims).toHaveBeenCalledOnce();
    expect(claimSnapshots).toEqual([["spawn-fast", "spawn-slow"]]);
    expect(onYield).toHaveBeenCalledOnce();
  });

  it("returns nothing_pending after waiting for a refused sibling spawn", async () => {
    let spawnFinished = false;
    const claimSnapshots: boolean[] = [];
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
        spawnFinished = true;
        return {
          content: [{ type: "text" as const, text: "forbidden" }],
          details: { status: "forbidden", error: "not allowed" },
        };
      },
    };
    const claims = vi.fn(() => {
      claimSnapshots.push(spawnFinished);
      return false;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent([spawn, tool], {}, [
      [
        { ...makeCall("sessions_yield", "yield-first"), arguments: {} },
        makeCall("sessions_spawn", "spawn-refused"),
      ],
      answer,
    ]);

    await agent.prompt("start");

    expect(claims).toHaveBeenCalledOnce();
    expect(claimSnapshots).toEqual([true]);
    expect(onYield).not.toHaveBeenCalled();
    expect(toolResultMessages(events)).toContainEqual(
      expect.objectContaining({
        toolCallId: "yield-first",
        details: expect.objectContaining({ status: "nothing_pending" }),
      }),
    );
  });

  it("preserves a later tool's repeat streak across mixed-batch result finalization", async () => {
    const claims = vi.fn(() => false);
    const tool = createSessionsYieldTool({ sessionId: "s", onYield: vi.fn(), claimYield: claims });
    const executed: string[] = [];
    const { agent } = captureAgent([tool, makeTool("read", executed)], {}, [
      [
        ...nothingPendingYield(0),
        ...Array.from({ length: 19 }, (_, index) => makeCall("read", `read-${index}`)),
      ],
      [makeCall("read", "read-20")],
      answer,
    ]);

    await agent.prompt("start");

    expect(claims).toHaveBeenCalledTimes(1);
    expect(executed).toHaveLength(19);
    expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: TOOL_REPEAT_LIMIT_CODE });
  });
});

describe("sessions_yield sibling batch settlement", () => {
  const answer = [{ type: "text" as const, text: "done" }];
  const localErrorRuntime = (failure: Error) => ({
    streamSimple: () => {
      throw new Error("unused direct stream");
    },
    isLocalError: (error: unknown) => error === failure,
  });
  const yieldCall = (id: string) => ({ ...makeCall("sessions_yield", id), arguments: {} });

  it("rejects a batch boundedly when a started sibling spawn fails locally", async () => {
    const failure = new Error("local persistence failure");
    const spawnStarted = createDeferred();
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        spawnStarted.resolve();
        throw failure;
      },
    };
    const claims = vi.fn(() => false);
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent } = captureAgent([spawn, tool], { runtime: localErrorRuntime(failure) }, [
      [yieldCall("yield-first"), makeCall("sessions_spawn", "spawn-fails")],
      answer,
    ]);

    let settled = false;
    let rejection: unknown;
    const run = agent.prompt("start").then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        rejection = error;
      },
    );
    await spawnStarted.promise;
    await setImmediate();
    try {
      expect(settled).toBe(true);
      expect(rejection).toBe(failure);
    } finally {
      if (!settled) {
        agent.abort(new Error("test cleanup"));
      }
      await run;
    }
  });

  it("keeps parallel siblings running while yield claims and preserves transcript order", async () => {
    const order: string[] = [];
    const readGate = createDeferred();
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        order.push("spawn:finished");
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const read = {
      ...makeTool("read"),
      execute: async () => {
        order.push("read:started");
        await readGate.promise;
        order.push("read:finished");
        return { content: [{ type: "text" as const, text: "read result" }], details: {} };
      },
    };
    const claims = vi.fn(() => {
      order.push("claim");
      readGate.resolve();
      return true;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent([spawn, read, tool], {}, [
      [yieldCall("yield-first"), makeCall("sessions_spawn", "spawn-1"), makeCall("read", "read-1")],
      answer,
    ]);

    await agent.prompt("start");

    expect(order.indexOf("read:started")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("read:started")).toBeLessThan(order.indexOf("claim"));
    expect(order.indexOf("claim")).toBeLessThan(order.indexOf("read:finished"));
    expect(onYield).toHaveBeenCalledOnce();
    expect(toolResultMessages(events).map((message) => message.toolCallId)).toEqual([
      "yield-first",
      "spawn-1",
      "read-1",
    ]);
  });

  it("lets yield proceed while an unrelated sibling is held before its implementation starts", async () => {
    const admissionEntered = createDeferred();
    const admission = createDeferred();
    const spawnFinished = createDeferred();
    const order: string[] = [];
    let readStarted = false;
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        order.push("spawn:finished");
        spawnFinished.resolve();
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const read = makeTool("read");
    attachInternalToolExecutionPreparer(read, async () => ({
      kind: "ready",
      args: {},
      execute: async (onImplementationStart) => {
        admissionEntered.resolve();
        await admission.promise;
        onImplementationStart?.();
        readStarted = true;
        order.push("read:started");
        return { content: [{ type: "text" as const, text: "read result" }], details: {} };
      },
      dispose: () => {},
    }));
    const claims = vi.fn(() => {
      order.push("claim");
      return true;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent([spawn, read, tool], {}, [
      [yieldCall("yield-first"), makeCall("sessions_spawn", "spawn-1"), makeCall("read", "read-1")],
      answer,
    ]);

    const run = agent.prompt("start");
    await admissionEntered.promise;
    await spawnFinished.promise;
    await setImmediate();
    try {
      expect(claims).toHaveBeenCalledOnce();
      expect(readStarted).toBe(false);
      expect(order).not.toContain("read:started");
    } finally {
      admission.resolve();
      await run;
    }

    expect(order.indexOf("spawn:finished")).toBeLessThan(order.indexOf("claim"));
    expect(order.indexOf("claim")).toBeLessThan(order.indexOf("read:started"));
    expect(toolResultMessages(events).map((message) => message.toolCallId)).toEqual([
      "yield-first",
      "spawn-1",
      "read-1",
    ]);
  });

  it("lets yield proceed when a sibling spawn completes before implementation while another sibling waits in admission", async () => {
    const admissionEntered = createDeferred();
    const admission = createDeferred();
    const spawnFinished = createDeferred();
    const order: string[] = [];
    let readStarted = false;
    const spawn = { ...makeTool("spawn"), name: "sessions_spawn" };
    attachInternalToolExecutionPreparer(spawn, async () => ({
      kind: "ready",
      args: {},
      execute: async () => {
        order.push("spawn:finished");
        spawnFinished.resolve();
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
      dispose: () => {},
    }));
    const read = makeTool("read");
    attachInternalToolExecutionPreparer(read, async () => ({
      kind: "ready",
      args: {},
      execute: async (onImplementationStart) => {
        admissionEntered.resolve();
        await admission.promise;
        onImplementationStart?.();
        readStarted = true;
        order.push("read:started");
        return { content: [{ type: "text" as const, text: "read result" }], details: {} };
      },
      dispose: () => {},
    }));
    const claims = vi.fn(() => {
      order.push("claim");
      return true;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent([spawn, read, tool], {}, [
      [yieldCall("yield-first"), makeCall("sessions_spawn", "spawn-1"), makeCall("read", "read-1")],
      answer,
    ]);

    const run = agent.prompt("start");
    await admissionEntered.promise;
    await spawnFinished.promise;
    await setImmediate();
    try {
      expect(claims).toHaveBeenCalledOnce();
      expect(readStarted).toBe(false);
      expect(order).not.toContain("read:started");
    } finally {
      admission.resolve();
      await run;
    }
    expect(order.indexOf("spawn:finished")).toBeLessThan(order.indexOf("claim"));
    expect(order.indexOf("claim")).toBeLessThan(order.indexOf("read:started"));
    expect(toolResultMessages(events).map((message) => message.toolCallId)).toEqual([
      "yield-first",
      "spawn-1",
      "read-1",
    ]);
  });

  it("does not claim yield when cancellation lands before the resumed waiter claims", async () => {
    const controller = new AbortController();
    const abortReason = new Error("cancelled after sibling settlement");
    const claims = vi.fn(() => true);
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const execution = runWithAgentToolExecutionContext(
      {
        assistantMessage: makeAgentAssistantMessage({
          content: [],
          api: "test-api",
          provider: "test-provider",
          stopReason: "toolUse",
        }),
        toolCall: { type: "toolCall", id: "yield-abort", name: "sessions_yield", arguments: {} },
        toolBatch: {
          waitForSiblingToolCalls: () => {
            const settled = Promise.resolve();
            queueMicrotask(() => {
              controller.abort(abortReason);
            });
            return settled;
          },
        },
      },
      () => tool.execute("yield-abort", {}, controller.signal),
    );

    await expect(execution).rejects.toBe(abortReason);
    expect(claims).not.toHaveBeenCalled();
    expect(onYield).not.toHaveBeenCalled();
  });

  it("cancels a waiting yield without claiming or stranding the batch", async () => {
    const spawnStarted = createDeferred();
    const spawnRelease = createDeferred();
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        spawnStarted.resolve();
        await spawnRelease.promise;
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const claims = vi.fn(() => true);
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent([spawn, tool], {}, [
      [yieldCall("yield-first"), makeCall("sessions_spawn", "spawn-1")],
      answer,
    ]);

    const run = agent.prompt("start");
    await spawnStarted.promise;
    agent.abort(new Error("operator cancelled"));
    spawnRelease.resolve();
    await run;

    expect(claims).not.toHaveBeenCalled();
    expect(onYield).not.toHaveBeenCalled();
    expect(
      toolResultMessages(events).find((message) => message.toolCallId === "yield-first"),
    ).toMatchObject({ isError: true });
  });

  it("rejects boundedly when an admission failure precedes a later sibling spawn", async () => {
    const admissionFailure = new Error("local admission failure");
    const blocked = makeTool("blocked");
    attachInternalToolExecutionPreparer(blocked, async () => ({
      kind: "ready",
      args: {},
      execute: async () => {
        throw admissionFailure;
      },
      dispose: () => {},
    }));
    let spawnExecuted = false;
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        spawnExecuted = true;
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const claims = vi.fn(() => false);
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent } = captureAgent(
      [spawn, blocked, tool],
      { runtime: localErrorRuntime(admissionFailure) },
      [
        [
          yieldCall("yield-first"),
          makeCall("blocked", "blocked-1"),
          makeCall("sessions_spawn", "spawn-later"),
        ],
        answer,
      ],
    );

    let settled = false;
    let rejection: unknown;
    const run = agent.prompt("start").then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        rejection = error;
      },
    );
    await setImmediate();
    try {
      expect(settled).toBe(true);
      expect(rejection).toBe(admissionFailure);
      expect(spawnExecuted).toBe(false);
      expect(onYield).not.toHaveBeenCalled();
    } finally {
      if (!settled) {
        agent.abort(new Error("test cleanup"));
      }
      await run;
    }
  });

  it("releases an unstarted sibling spawn before exceptional drain when synthetic completion throws", async () => {
    const admissionFailure = new Error("local admission failure");
    const completionFailure = new Error("synthetic completion failure");
    const startedEntered = createDeferred();
    const startedGate = createDeferred();
    const blocked = makeTool("blocked");
    attachInternalToolExecutionPreparer(blocked, async () => ({
      kind: "ready",
      args: {},
      execute: async () => {
        throw admissionFailure;
      },
      dispose: () => {},
    }));
    let spawnExecuted = false;
    const disposedByCall = new Map<string, number>();
    const spawn = { ...makeTool("spawn"), name: "sessions_spawn" };
    attachInternalToolExecutionPreparer(spawn, async ({ toolCallId }) => ({
      kind: "ready",
      args: {},
      execute: async (onImplementationStart) => {
        if (toolCallId === "spawn-started") {
          onImplementationStart?.();
          startedEntered.resolve();
          await startedGate.promise;
          return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
        }
        spawnExecuted = true;
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
      dispose: () => {
        disposedByCall.set(toolCallId, (disposedByCall.get(toolCallId) ?? 0) + 1);
      },
    }));
    const claims = vi.fn(() => false);
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent(
      [spawn, blocked, tool],
      {
        runtime: {
          ...localErrorRuntime(admissionFailure),
          isLocalError: (error: unknown) =>
            error === admissionFailure ||
            (error instanceof AggregateError && error.cause === admissionFailure),
        },
      },
      [
        [
          yieldCall("yield-first"),
          makeCall("sessions_spawn", "spawn-started"),
          makeCall("blocked", "blocked-1"),
          makeCall("sessions_spawn", "spawn-later"),
        ],
        answer,
      ],
    );
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end" && event.toolCallId === "blocked-1") {
        throw completionFailure;
      }
    });

    let settled = false;
    let rejection: unknown;
    const run = agent.prompt("start").then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        rejection = error;
      },
    );
    await startedEntered.promise;
    await setImmediate();
    try {
      expect(settled).toBe(false);
      expect(claims).not.toHaveBeenCalled();
      expect(disposedByCall.get("spawn-later")).toBe(1);
      expect(disposedByCall.get("spawn-started")).toBeUndefined();
    } finally {
      startedGate.resolve();
      await setImmediate();
      if (!settled) {
        agent.abort(new Error("test cleanup"));
      }
      await run;
    }

    expect(settled).toBe(true);
    expect(rejection).toBeInstanceOf(AggregateError);
    const aggregate = rejection as AggregateError;
    expect(aggregate.cause).toBe(admissionFailure);
    expect(aggregate.errors).toEqual([admissionFailure, completionFailure]);
    expect(spawnExecuted).toBe(false);
    expect(disposedByCall.get("spawn-started")).toBe(1);
    expect(disposedByCall.get("spawn-later")).toBe(1);
    expect(claims).toHaveBeenCalledOnce();
    expect(onYield).not.toHaveBeenCalled();
    expect(toolResultMessages(events).map((message) => message.toolCallId)).toEqual([
      "yield-first",
      "spawn-started",
    ]);
  });

  it("launches a sibling spawn past an earlier admission that depends on yield", async () => {
    const admissionEntered = createDeferred();
    const admissionRelease = createDeferred();
    const order: string[] = [];
    let spawnFinished = false;
    const blocked = makeTool("blocked");
    attachInternalToolExecutionPreparer(blocked, async () => ({
      kind: "ready",
      args: {},
      execute: async (onImplementationStart) => {
        admissionEntered.resolve();
        await admissionRelease.promise;
        onImplementationStart?.();
        order.push("blocked:started");
        return { content: [{ type: "text" as const, text: "blocked result" }], details: {} };
      },
      dispose: () => {},
    }));
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        spawnFinished = true;
        order.push("spawn:finished");
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const claims = vi.fn(() => {
      order.push("claim");
      admissionRelease.resolve();
      return spawnFinished;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent([spawn, blocked, tool], {}, [
      [
        yieldCall("yield-first"),
        makeCall("blocked", "blocked-1"),
        makeCall("sessions_spawn", "spawn-1"),
      ],
      answer,
    ]);

    const run = agent.prompt("start");
    await admissionEntered.promise;
    await setImmediate();
    try {
      expect(claims).toHaveBeenCalledOnce();
      expect(spawnFinished).toBe(true);
      expect(onYield).toHaveBeenCalledOnce();
    } finally {
      admissionRelease.resolve();
      await run;
    }

    expect(order).toEqual(["spawn:finished", "claim", "blocked:started"]);
    expect(toolResultMessages(events).map((message) => message.toolCallId)).toEqual([
      "yield-first",
      "blocked-1",
      "spawn-1",
    ]);
  });

  it("drains every pre-start completion before cleanup releases yield or returns", async () => {
    const firstFailure = new Error("first pre-start completion failed");
    const secondFailure = new Error("second pre-start completion failed");
    const secondCompletionEntered = createDeferred();
    const secondCompletionRelease = createDeferred();
    let secondCompletionFinished = false;
    const claimSnapshots: boolean[] = [];
    const disposedByCall = new Map<string, number>();
    const spawn = { ...makeTool("spawn"), name: "sessions_spawn" };
    attachInternalToolExecutionPreparer(spawn, async ({ toolCallId }) => ({
      kind: "ready",
      args: {},
      execute: async () => ({
        content: [{ type: "text" as const, text: "accepted" }],
        details: {},
      }),
      dispose: () => {
        disposedByCall.set(toolCallId, (disposedByCall.get(toolCallId) ?? 0) + 1);
      },
    }));
    const claims = vi.fn(() => {
      claimSnapshots.push(secondCompletionFinished);
      return false;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent(
      [spawn, tool],
      {
        runtime: {
          ...localErrorRuntime(secondFailure),
          isLocalError: (error: unknown) =>
            error === firstFailure ||
            error === secondFailure ||
            (error instanceof AggregateError && error.cause === firstFailure),
        },
        afterToolOutcome: async ({ toolCall }) => {
          if (toolCall.id === "spawn-b") {
            secondCompletionEntered.resolve();
            await secondCompletionRelease.promise;
            secondCompletionFinished = true;
            throw secondFailure;
          }
          return undefined;
        },
      },
      [
        [
          yieldCall("yield-first"),
          makeCall("sessions_spawn", "spawn-a"),
          makeCall("sessions_spawn", "spawn-b"),
        ],
        answer,
      ],
    );
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end" && event.toolCallId === "spawn-a") {
        throw firstFailure;
      }
    });

    let settled = false;
    let rejection: unknown;
    const run = agent.prompt("start").then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        rejection = error;
      },
    );
    await secondCompletionEntered.promise;
    await setImmediate();
    try {
      expect(claimSnapshots).toEqual([]);
      expect(settled).toBe(false);
    } finally {
      secondCompletionRelease.resolve();
      await setImmediate();
      if (!settled) {
        agent.abort(new Error("test cleanup"));
      }
      await run;
    }

    expect(claimSnapshots).toEqual([true]);
    expect(onYield).not.toHaveBeenCalled();
    expect(rejection).toBeInstanceOf(AggregateError);
    const aggregate = rejection as AggregateError;
    expect(aggregate.cause).toBe(firstFailure);
    expect(aggregate.errors).toEqual([firstFailure, secondFailure]);
    expect(disposedByCall.get("spawn-a")).toBe(1);
    expect(disposedByCall.get("spawn-b")).toBe(1);
    expect(toolResultMessages(events).map((message) => message.toolCallId)).toEqual([
      "yield-first",
    ]);
  });

  it("tracks a sibling admission held beyond yield completion until it settles once", async () => {
    const admissionEntered = createDeferred();
    const admissionRelease = createDeferred();
    const order: string[] = [];
    let blockedStarts = 0;
    let blockedDisposals = 0;
    let settled = false;
    const blocked = makeTool("blocked");
    attachInternalToolExecutionPreparer(blocked, async () => ({
      kind: "ready",
      args: {},
      execute: async (onImplementationStart) => {
        admissionEntered.resolve();
        await admissionRelease.promise;
        onImplementationStart?.();
        blockedStarts += 1;
        order.push("blocked:started");
        return { content: [{ type: "text" as const, text: "blocked result" }], details: {} };
      },
      dispose: () => {
        blockedDisposals += 1;
        order.push("blocked:disposed");
      },
    }));
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        order.push("spawn:finished");
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const claims = vi.fn(() => {
      order.push("claim");
      return true;
    });
    const onYield = vi.fn(() => {
      order.push("yield");
    });
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent([spawn, blocked, tool], {}, [
      [
        yieldCall("yield-first"),
        makeCall("blocked", "blocked-1"),
        makeCall("sessions_spawn", "spawn-1"),
      ],
      answer,
    ]);

    const run = agent.prompt("start").then(() => {
      settled = true;
    });
    await admissionEntered.promise;
    await setImmediate();
    try {
      expect(claims).toHaveBeenCalledOnce();
      expect(onYield).toHaveBeenCalledOnce();
      expect(blockedStarts).toBe(0);
      expect(blockedDisposals).toBe(0);
      expect(settled).toBe(false);
      expect(order).not.toContain("blocked:disposed");
    } finally {
      admissionRelease.resolve();
      await run;
    }

    expect(blockedStarts).toBe(1);
    expect(blockedDisposals).toBe(1);
    expect(order.indexOf("spawn:finished")).toBeLessThan(order.indexOf("claim"));
    expect(order.indexOf("claim")).toBeLessThan(order.indexOf("blocked:started"));
    expect(toolResultMessages(events).map((message) => message.toolCallId)).toEqual([
      "yield-first",
      "blocked-1",
      "spawn-1",
    ]);
  });

  it("settles the tracker when a bypassed admission rejects after a later sibling finishes", async () => {
    const admissionFailure = new Error("late bypassed admission failed");
    const admissionEntered = createDeferred();
    const admissionRelease = createDeferred();
    const disposedByCall = new Map<string, number>();
    const order: string[] = [];
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      prepareArguments: (args: unknown) => {
        const record = args as Record<string, unknown>;
        if (record.rewrite !== true) {
          return record;
        }
        const rewritten = { ...record };
        delete rewritten.rewrite;
        return rewritten;
      },
    };
    attachInternalToolExecutionPreparer(spawn, async ({ toolCallId }) => ({
      kind: "ready",
      args: {},
      execute: async (onImplementationStart) => {
        if (toolCallId === "spawn-A") {
          admissionEntered.resolve();
          order.push("A:held");
          await admissionRelease.promise;
          order.push("A:rejected");
          throw admissionFailure;
        }
        onImplementationStart?.();
        order.push("B:finished");
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
      dispose: () => {
        disposedByCall.set(toolCallId, (disposedByCall.get(toolCallId) ?? 0) + 1);
      },
    }));
    const claims = vi.fn(() => {
      order.push("claim");
      return false;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent } = captureAgent(
      [spawn, tool],
      {
        runtime: {
          ...localErrorRuntime(admissionFailure),
          isLocalError: (error: unknown) => error === admissionFailure,
        },
      },
      [
        [
          yieldCall("yield-first"),
          { ...makeCall("sessions_spawn", "spawn-A"), arguments: { rewrite: true } },
          makeCall("sessions_spawn", "spawn-B"),
        ],
        answer,
      ],
    );

    let rejection: unknown;
    const run = agent.prompt("start").then(
      () => undefined,
      (error: unknown) => {
        rejection = error;
      },
    );
    await admissionEntered.promise;
    await setImmediate();
    try {
      expect(claims).not.toHaveBeenCalled();
      expect(order).toContain("B:finished");
      admissionRelease.resolve();
      await withTestTimeout(run, 2_000, "late admission rejection stranded the yield batch");
    } finally {
      admissionRelease.resolve();
    }

    expect(claims).toHaveBeenCalledOnce();
    expect(rejection).toBe(admissionFailure);
    expect(order.indexOf("B:finished")).toBeLessThan(order.indexOf("claim"));
    expect(disposedByCall.get("spawn-A")).toBe(1);
    expect(disposedByCall.get("spawn-B")).toBe(1);
  });

  it("drains late-started admissions in original index order when completion throws", async () => {
    const admissionFailure = new Error("blocker admission failed");
    const completionFailure = new Error("unstarted completion failed");
    const admissionEntered = createDeferred();
    const admissionRelease = createDeferred();
    const order: string[] = [];
    const blocked = makeTool("blocked");
    attachInternalToolExecutionPreparer(blocked, async () => ({
      kind: "ready",
      args: {},
      execute: async (onImplementationStart) => {
        admissionEntered.resolve();
        await admissionRelease.promise;
        onImplementationStart?.();
        order.push("blocked:started");
        return { content: [{ type: "text" as const, text: "blocked result" }], details: {} };
      },
      dispose: () => {},
    }));
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        order.push("spawn:finished");
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    const blocker = makeTool("blocker");
    attachInternalToolExecutionPreparer(blocker, async () => ({
      kind: "ready",
      args: {},
      execute: async () => {
        throw admissionFailure;
      },
      dispose: () => {},
    }));
    const claims = vi.fn(() => {
      order.push("claim");
      admissionRelease.resolve();
      return true;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const { agent, events } = captureAgent(
      [spawn, blocked, blocker, tool],
      {
        runtime: {
          ...localErrorRuntime(admissionFailure),
          isLocalError: (error: unknown) =>
            error === admissionFailure ||
            (error instanceof AggregateError && error.cause === admissionFailure),
        },
      },
      [
        [
          yieldCall("yield-first"),
          makeCall("blocked", "blocked-1"),
          makeCall("sessions_spawn", "spawn-1"),
          makeCall("blocker", "blocker-1"),
        ],
        answer,
      ],
    );
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end" && event.toolCallId === "blocker-1") {
        throw completionFailure;
      }
    });

    let rejection: unknown;
    const run = agent.prompt("start").then(
      () => undefined,
      (error: unknown) => {
        rejection = error;
      },
    );
    await admissionEntered.promise;
    await setImmediate();
    admissionRelease.resolve();
    await run;

    expect(order.indexOf("spawn:finished")).toBeLessThan(order.indexOf("blocked:started"));
    expect(rejection).toBeInstanceOf(AggregateError);
    expect((rejection as AggregateError).errors).toEqual([admissionFailure, completionFailure]);
    expect(toolResultMessages(events).map((message) => message.toolCallId)).toEqual([
      "yield-first",
      "blocked-1",
      "spawn-1",
    ]);
  });
});

describe("sessions_yield cancellation and steered input races", () => {
  const answer = [{ type: "text" as const, text: "done" }];
  const yieldCall = (id: string, args: Record<string, unknown> = {}) => ({
    ...makeCall("sessions_yield", id),
    arguments: args,
  });

  function gatedSpawn() {
    const started = createDeferred();
    const release = createDeferred();
    const spawn = {
      ...makeTool("spawn"),
      name: "sessions_spawn",
      execute: async () => {
        started.resolve();
        await release.promise;
        return { content: [{ type: "text" as const, text: "accepted" }], details: {} };
      },
    };
    return { spawn, started, release };
  }

  it("rolls back an acquired claim when cancellation lands while claiming", async () => {
    const controller = new AbortController();
    const abortReason = new Error("cancelled during claim");
    const claimEntered = createDeferred();
    const claimRelease = createDeferred();
    const rollbackRelease = createDeferred();
    const rollback = vi.fn(async () => {
      await rollbackRelease.promise;
    });
    const claimYield = vi.fn(async () => {
      claimEntered.resolve();
      await claimRelease.promise;
      return {
        pendingChildren: [
          {
            runId: "child",
            childSessionKey: "agent:main:subagent:child",
            state: "running" as const,
            wakeArmed: true,
          },
        ],
        rollback,
      };
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", claimYield, onYield });
    let outcome: { status: "resolved" | "rejected"; value: unknown } | undefined;
    const run = tool.execute("yield-cancel", {}, controller.signal).then(
      (value) => {
        outcome = { status: "resolved", value };
      },
      (error: unknown) => {
        outcome = { status: "rejected", value: error };
      },
    );
    await claimEntered.promise;
    controller.abort(abortReason);
    claimRelease.resolve();
    await setImmediate();
    try {
      expect(rollback).toHaveBeenCalledOnce();
      expect(outcome).toBeUndefined();
      expect(onYield).not.toHaveBeenCalled();
    } finally {
      rollbackRelease.resolve();
      await run;
    }

    expect(outcome).toEqual({ status: "rejected", value: abortReason });
    expect(onYield).not.toHaveBeenCalled();
  });

  it("surfaces cancellation and rollback failures together without yielding", async () => {
    const controller = new AbortController();
    const abortReason = new Error("cancelled during claim");
    const rollbackFailure = new Error("claim rollback failed");
    const claimEntered = createDeferred();
    const claimRelease = createDeferred();
    const rollback = vi.fn(() => {
      throw rollbackFailure;
    });
    const claimYield = vi.fn(async () => {
      claimEntered.resolve();
      await claimRelease.promise;
      return { pendingChildren: [], rollback };
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", claimYield, onYield });
    const execution = tool.execute("yield-cancel", {}, controller.signal);
    await claimEntered.promise;
    controller.abort(abortReason);
    claimRelease.resolve();
    const rejection = await execution.catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(AggregateError);
    const aggregate = rejection as AggregateError;
    expect(aggregate.cause).toBe(abortReason);
    expect(aggregate.errors).toEqual([abortReason, rollbackFailure]);
    expect(rollback).toHaveBeenCalledOnce();
    expect(onYield).not.toHaveBeenCalled();
  });

  it("does not yield when an unrollbacked claim completes after cancellation", async () => {
    const controller = new AbortController();
    const abortReason = new Error("cancelled during claim");
    const claimEntered = createDeferred();
    const claimRelease = createDeferred();
    const claimYield = vi.fn(async () => {
      claimEntered.resolve();
      await claimRelease.promise;
      return true;
    });
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", claimYield, onYield });
    const execution = tool.execute("yield-cancel", {}, controller.signal);
    await claimEntered.promise;
    controller.abort(abortReason);
    claimRelease.resolve();
    await expect(execution).rejects.toBe(abortReason);
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    { label: "without an acknowledgment", acknowledgment: undefined },
    { label: "with a previously supplied acknowledgment", acknowledgment: "Working on it." },
  ])(
    "requires acknowledgment when fresh steered input arrives while waiting for a sibling spawn $label",
    async ({ acknowledgment }) => {
      const operation = {};
      const { spawn, started, release } = gatedSpawn();
      const rollback = vi.fn();
      const claims = vi.fn(() => ({ claimed: true as const, rollback }));
      const onYield = vi.fn();
      const tool = createSessionsYieldTool({
        sessionId: "s",
        claimYield: claims,
        onYield,
        claimAcknowledgmentGate: () => claimSteeredUserInputAcknowledgmentGate(operation),
      });
      const { agent, events } = captureAgent([spawn, tool], {}, [
        [
          makeCall("sessions_spawn", "spawn-1"),
          yieldCall("yield-1", acknowledgment ? { acknowledgment } : {}),
        ],
        answer,
      ]);

      const run = agent.prompt("start");
      await started.promise;
      noteReplyOperationSteeredUserInput(operation);
      release.resolve();
      await run;

      expect(claims).toHaveBeenCalledOnce();
      expect(rollback).toHaveBeenCalledOnce();
      expect(onYield).not.toHaveBeenCalled();
      expect(toolResultMessages(events)).toContainEqual(
        expect.objectContaining({
          toolCallId: "yield-1",
          details: expect.objectContaining({ status: "acknowledgment_required" }),
        }),
      );
    },
  );

  it("accepts a supplied acknowledgment for steered input that predates sibling waiting", async () => {
    const operation = {};
    noteReplyOperationSteeredUserInput(operation);
    const { spawn, started, release } = gatedSpawn();
    const claims = vi.fn(() => true);
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({
      sessionId: "s",
      claimYield: claims,
      onYield,
      claimAcknowledgmentGate: () => claimSteeredUserInputAcknowledgmentGate(operation),
    });
    const { agent, events } = captureAgent([spawn, tool], {}, [
      [
        makeCall("sessions_spawn", "spawn-1"),
        yieldCall("yield-1", { acknowledgment: "Working on it." }),
      ],
      answer,
    ]);

    const run = agent.prompt("start");
    await started.promise;
    release.resolve();
    await run;

    expect(claims).toHaveBeenCalledOnce();
    expect(onYield).toHaveBeenCalledExactlyOnceWith("Turn yielded.", "Working on it.", undefined);
    expect(toolResultMessages(events)).toContainEqual(
      expect.objectContaining({
        toolCallId: "yield-1",
        details: { status: "yielded", acknowledgment: "Working on it." },
      }),
    );
  });
});
