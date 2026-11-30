import { describe, expect, it } from "vitest";
import { CLI_STREAM_JSON_OUTPUT_LIMITS } from "./cli-output-stream-limits.js";
import { createCliJsonlStreamingParser } from "./cli-output-stream.js";

const { maxTurnRawChars, maxPendingLineChars } = CLI_STREAM_JSON_OUTPUT_LIMITS;
const AGENT_CALL = "agent-call-1";
// Upstream sizes these fixtures for its 8 MiB default; the fork raises the budget
// by a whole factor, so record counts scale with it and still cross the budget.
const BUDGET_SCALE = maxTurnRawChars / (8 * 1024 * 1024);
// 300 * 40 KiB = 12 MiB per 8 MiB of budget: well past the raw limit.
const OVER_BUDGET_RECORDS = 300 * BUDGET_SCALE;
// Half the raw budget per payload: two of them cross the raw budget while one
// line still fits under the pending-line budget.
const HALF_BUDGET = Math.ceil(maxTurnRawChars / 2) + 1;
// Discarded child records are charged 64 characters plus their newline.
const SUBAGENT_RECORD_FRAME_CHARS = 65;

function createParser(onProgress?: (id: string) => void) {
  return createCliJsonlStreamingParser({
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    providerId: "claude-cli",
    onAssistantDelta: () => {},
    onAttributedSubagentProgress: onProgress,
  });
}

function runTurn(parentToolUseId: string | null, records: number, chars: number, unit = "r") {
  const progress: string[] = [];
  const parser = createParser((id) => progress.push(id));
  const push = (record: unknown) => parser.push(`${JSON.stringify(record)}\n`);
  const agentCall = {
    type: "tool_use",
    id: AGENT_CALL,
    name: "Agent",
    input: { prompt: "research" },
  };
  push({ type: "assistant", message: { id: "parent-call", content: [agentCall] } });
  for (let index = 0; index < records; index += 1) {
    // Mixed parent records retain raw accounting; only child attribution earns a discount.
    push({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: `sub-${index}`, content: unit.repeat(chars) },
          { type: "text", text: "note" },
        ],
      },
      parent_tool_use_id: parentToolUseId,
    });
  }
  push({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: AGENT_CALL, content: "findings" }] },
  });
  push({
    type: "assistant",
    message: { id: "final-message", content: [{ type: "text", text: "completed" }] },
  });
  push({ type: "result", subtype: "success", result: "completed" });
  parser.finish();
  return { parser, progress };
}

describe("Claude subagent output budget", () => {
  it("keeps the parent reply after subagent traffic far beyond the raw limit", () => {
    // Forwarded subagent tool results well past the raw budget, which the parser never keeps.
    const { parser, progress } = runTurn(AGENT_CALL, OVER_BUDGET_RECORDS, 40 * 1024);
    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutput()?.text).toBe("completed");
    expect(progress.length).toBe(OVER_BUDGET_RECORDS);
    expect(new Set(progress)).toEqual(new Set([AGENT_CALL]));
  });

  it("still bounds the same volume in the parent conversation", () => {
    const { parser } = runTurn(null, OVER_BUDGET_RECORDS, 40 * 1024);
    expect(parser.getErrorText()).toContain(`exceeded ${maxTurnRawChars} characters`);
    expect(parser.getOutput()?.text).toBe("");
  });

  it("charges retained child-attributed text deltas against the parent budget", () => {
    const parser = createParser();
    for (let index = 0; index < 2; index += 1) {
      parser.push(
        `${JSON.stringify({
          type: "stream_event",
          parent_tool_use_id: AGENT_CALL,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "r".repeat(HALF_BUDGET) },
          },
        })}\n`,
      );
    }
    parser.finish();
    expect(parser.getErrorText()).toContain(`exceeded ${maxTurnRawChars} characters`);
  });

  it("still bounds a subagent flood by its fixed per-record charge", () => {
    const records = Math.floor(maxTurnRawChars / SUBAGENT_RECORD_FRAME_CHARS) + 1;
    const { parser } = runTurn(AGENT_CALL, records, 1);
    expect(parser.getErrorText()).toContain(`exceeded ${maxTurnRawChars} characters`);
  });
});

it.each([
  {
    name: "mixed item",
    extra: {
      item: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "retained" }],
      },
    },
  },
  { name: "non-string attribution", extra: { parent_tool_use_id: 1 } },
  { name: "empty attribution", extra: { parent_tool_use_id: " " } },
  { name: "oversized attribution", extra: { parent_tool_use_id: "x".repeat(129) } },
  { name: "unknown format", extra: { type: "unknown" } },
])("keeps the full charge for $name", ({ extra }) => {
  const parser = createParser();
  for (let index = 0; index < 2; index++) {
    parser.push(
      JSON.stringify({
        type: "assistant",
        parent_tool_use_id: AGENT_CALL,
        message: { content: [{ type: "text", text: "x".repeat(HALF_BUDGET) }] },
        ...extra,
      }) + "\n",
    );
  }
  parser.finish();
  expect(parser.getErrorText()).toContain(`exceeded ${maxTurnRawChars} characters`);
  expect(parser.getOutput()?.text).toBe("");
});

it("rejects an individually oversized discarded child line", () => {
  const parser = createParser();
  parser.push(
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: AGENT_CALL,
      message: { content: [{ type: "text", text: "x".repeat(maxPendingLineChars + 1) }] },
    }) + "\n",
  );
  parser.finish();
  expect(parser.getErrorText()).toContain(`line exceeded ${maxPendingLineChars} characters`);
});

it("preserves unicode parent text after discarded child messages", () => {
  const parser = createParser();
  const answer = "你好 🦞 café";
  parser.push(
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: AGENT_CALL,
      message: { content: [{ type: "text", text: "🦞".repeat(1000) }] },
    }) + "\n",
  );
  parser.push(JSON.stringify({ type: "result", result: answer }) + "\n");
  parser.finish();
  expect(parser.getErrorText()).toBeNull();
  expect(parser.getOutput()?.text).toBe(answer);
});

it("discounts discarded multibyte child payloads without losing their progress", () => {
  // 20 Ki emoji per record: 12 Mi UTF-16 units and 24 Mi UTF-8 bytes per 8 MiB of budget.
  const { parser, progress } = runTurn(AGENT_CALL, OVER_BUDGET_RECORDS, 20 * 1024, "🦞");
  expect(parser.getErrorText()).toBeNull();
  expect(parser.getOutput()?.text).toBe("completed");
  expect(progress).toHaveLength(OVER_BUDGET_RECORDS);
  expect(new Set(progress)).toEqual(new Set([AGENT_CALL]));
});
