import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeClaudeCliStreamJsonRecord } from "./cli-output-echoed-binary.js";
import { readClaudeAttributedSubagentProgressId } from "./cli-output-records.js";

// One long CLI turn (a reasoning-heavy coding run) can legitimately stream tens of
// MiB of JSONL before it finishes; the earlier 8 MiB char / 20k-line pair aborted
// such turns at the transport, after the work itself was already done.
//
// The char budget is the real memory guard: the parser retains the streamed
// assistant text, which costs about 2x its character count in RSS (measured on
// Node 26 without forced GC: 16 MiB retained -> +34 MiB peak RSS, 32 MiB -> +56
// MiB, 63 MiB -> +114 MiB). 64 MiB therefore bounds one turn at roughly 110-130
// MiB. The char budget is ALSO the single pending-line cap, so one line may hold
// up to 64 MiB on its own; framing scans only the new chunk (linear, ~5 ms for
// 16,384 chunks), so that cannot stall the process.
//
// The line budget scales with it to preserve the shipped design point: the old
// pair allowed ~419 characters per line (8 MiB / 20,000), so typical ~300-char
// JSONL lines hit the line cap near 6 MiB - BEFORE the char cap - which is why
// raising only the char budget would have changed nothing. 160,000 lines keeps
// that same ~419-char crossover (64 MiB / 160,000), so the char cap stays the
// binding guard for realistic line lengths while a flood of tiny frames (which
// the parser still bounds by count) is capped as before. Incremental
// partial-message frames are charged against chars but not against the line
// budget, so a token-delta-heavy turn cannot trip the line cap first.
//
// Concurrency context (host `gateway`, 2026-11-21): subagent maxConcurrent=8 per
// spawning session; ~100-130 MiB per in-flight turn is comfortable against the
// gateway's ~19 GiB resident and the host's 30 GiB. The gateway heap is capped
// well above this, so these caps, not an OOM, remain the first thing to trip.
const CLI_STREAM_JSON_DEFAULT_MAX_TURN_RAW_CHARS = 64 * 1024 * 1024;
const CLI_STREAM_JSON_DEFAULT_MAX_TURN_LINES = 160_000;
export const CLI_STREAM_JSON_OUTPUT_LIMITS = Object.freeze({
  maxTurnRawChars: CLI_STREAM_JSON_DEFAULT_MAX_TURN_RAW_CHARS,
  maxPendingLineChars: CLI_STREAM_JSON_DEFAULT_MAX_TURN_RAW_CHARS,
  maxTurnLines: CLI_STREAM_JSON_DEFAULT_MAX_TURN_LINES,
});

const PARTIAL_RECORD_METADATA_LIMITS = {
  uuid: 128,
  session_id: 128,
  parent_tool_use_id: 128,
  api_message_id: 64,
  thinking_display: 32,
} as const;
const PARTIAL_RECORD_KEYS = new Set([
  "type",
  "event",
  ...Object.keys(PARTIAL_RECORD_METADATA_LIMITS),
]);
const PARTIAL_EVENT_KEYS = new Set(["type", "index", "delta"]);

function readBoundedStreamEvent(
  parsed: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (
    parsed.type !== "stream_event" ||
    !isRecord(parsed.event) ||
    Object.keys(parsed).some((key) => !PARTIAL_RECORD_KEYS.has(key))
  ) {
    return undefined;
  }
  for (const [key, limit] of Object.entries(PARTIAL_RECORD_METADATA_LIMITS)) {
    const value = parsed[key];
    if (value != null && (typeof value !== "string" || value.length > limit)) {
      return undefined;
    }
  }
  const index = parsed.event.index;
  if (
    index !== undefined &&
    (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
  ) {
    return undefined;
  }
  return parsed.event;
}

function measureClaudePartialMessage(
  parsed: Record<string, unknown>,
  rawLine: string,
): number | undefined {
  const event = readBoundedStreamEvent(parsed);
  if (
    event?.type !== "content_block_delta" ||
    !isRecord(event.delta) ||
    Object.keys(event).some((key) => !PARTIAL_EVENT_KEYS.has(key))
  ) {
    return undefined;
  }
  const delta = event.delta;
  const field =
    delta.type === "text_delta"
      ? "text"
      : delta.type === "thinking_delta"
        ? "thinking"
        : delta.type === "input_json_delta"
          ? "partial_json"
          : undefined;
  const payload = field ? delta[field] : undefined;
  if (
    typeof payload !== "string" ||
    !payload ||
    (parsed.thinking_display != null && delta.type !== "thinking_delta") ||
    Object.keys(delta).some(
      (key) =>
        key !== "type" &&
        key !== field &&
        !(delta.type === "thinking_delta" && key === "estimated_tokens"),
    )
  ) {
    return undefined;
  }
  const estimatedTokens = delta.estimated_tokens;
  if (
    estimatedTokens != null &&
    (typeof estimatedTokens !== "number" || !Number.isFinite(estimatedTokens))
  ) {
    return undefined;
  }
  return (
    JSON.stringify(payload).length +
    32 +
    (estimatedTokens === undefined
      ? 0
      : JSON.stringify({ estimated_tokens: estimatedTokens }).length) +
    Math.max(0, rawLine.length - JSON.stringify(parsed).length)
  );
}

const CONTROL_FRAME_EVENT_KEYS = new Map<unknown, ReadonlySet<string>>([
  ["content_block_start", new Set(["type", "index", "content_block"])],
  ["content_block_delta", new Set(["type", "index", "delta"])],
  ["content_block_stop", new Set(["type", "index"])],
  ["message_stop", new Set(["type"])],
  ["message_delta", new Set(["type", "delta", "usage", "context_management"])],
]);
const PROGRESS_DELTA_KEYS = new Set(["type", "thinking", "estimated_tokens"]);
const SIGNATURE_DELTA_KEYS = new Set(["type", "signature"]);
const CONTROL_FRAME_DISCARDED_ALLOWANCE_CHARS = 8 * 1024;

function measureClaudeStreamControlFrame(
  parsed: Record<string, unknown>,
  rawLine: string,
): number | undefined {
  const event = readBoundedStreamEvent(parsed);
  const eventKeys = event ? CONTROL_FRAME_EVENT_KEYS.get(event.type) : undefined;
  if (!event || !eventKeys || Object.keys(event).some((key) => !eventKeys.has(key))) {
    return undefined;
  }
  const delta = isRecord(event.delta) ? event.delta : {};
  const progressTokens = delta.estimated_tokens;
  const progress =
    delta.type === "thinking_delta" &&
    delta.thinking === "" &&
    (progressTokens === null ||
      (typeof progressTokens === "number" && Number.isFinite(progressTokens))) &&
    Object.keys(delta).every((key) => PROGRESS_DELTA_KEYS.has(key));
  const signature =
    delta.type === "signature_delta" &&
    typeof delta.signature === "string" &&
    delta.signature.length > 0 &&
    Object.keys(delta).every((key) => SIGNATURE_DELTA_KEYS.has(key));
  if (
    (event.type === "content_block_delta" && !progress && !signature) ||
    (event.type === "content_block_start" && !isRecord(event.content_block)) ||
    (parsed.thinking_display != null && !progress)
  ) {
    return undefined;
  }
  const discarded = signature || event.type === "message_delta";
  const padding = Math.max(0, rawLine.length - JSON.stringify(parsed).length);
  if (discarded) {
    const overflow = rawLine.length - CONTROL_FRAME_DISCARDED_ALLOWANCE_CHARS;
    return 32 + Math.max(padding, overflow);
  }
  const retainedChars = progress
    ? JSON.stringify({ estimated_tokens: progressTokens }).length
    : event.type === "content_block_start"
      ? JSON.stringify(event.content_block).length
      : 0;
  return 32 + retainedChars + padding;
}

function measureClaudeRequestEnvelope(
  parsed: Record<string, unknown>,
  rawLine: string,
): number | undefined {
  const envelope =
    (parsed.type === "stream_event" &&
      isRecord(parsed.event) &&
      parsed.event.type === "message_start") ||
    (parsed.type === "system" && parsed.subtype === "status");
  return envelope
    ? 32 + Math.max(0, rawLine.length - CONTROL_FRAME_DISCARDED_ALLOWANCE_CHARS)
    : undefined;
}

function measureClaudeAssistantMessage(parsed: Record<string, unknown>): number | undefined {
  const content = isRecord(parsed.message) ? parsed.message.content : undefined;
  return parsed.type === "assistant" && Array.isArray(content)
    ? 32 + JSON.stringify(content).length
    : undefined;
}

function measureClaudeToolResultMessage(parsed: Record<string, unknown>): number | undefined {
  const content = isRecord(parsed.message) ? parsed.message.content : undefined;
  if (parsed.type !== "user" || !Array.isArray(content) || content.length === 0) {
    return undefined;
  }
  let idChars = 0;
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") {
      return undefined;
    }
    idChars += block.tool_use_id.length;
  }
  return 32 + idChars;
}

const CLAUDE_SUBAGENT_RECORD_CHARS = 64;

function measureClaudeSubagentRecord(parsed: Record<string, unknown>): number | undefined {
  if ((parsed.type !== "assistant" && parsed.type !== "user") || parsed.item != null) {
    return undefined;
  }
  const parentToolUseId = readClaudeAttributedSubagentProgressId(parsed);
  if (
    !parentToolUseId ||
    typeof parsed.parent_tool_use_id !== "string" ||
    parsed.parent_tool_use_id.length > 128
  ) {
    return undefined;
  }
  return CLAUDE_SUBAGENT_RECORD_CHARS;
}

const UNCOUNTED_FRAME_MAX_UNCHARGED_CHARS = 1024;

export function chargeClaudeStreamJsonLine(
  record: Record<string, unknown> | undefined,
  rawLine: string,
): { chars: number; countsFrame: boolean } {
  let discountedChars: number | undefined;
  try {
    discountedChars = record
      ? (measureClaudeSubagentRecord(record) ??
        measureClaudePartialMessage(record, rawLine) ??
        measureClaudeStreamControlFrame(record, rawLine) ??
        measureClaudeRequestEnvelope(record, rawLine) ??
        measureClaudeAssistantMessage(record) ??
        measureClaudeToolResultMessage(record))
      : undefined;
  } catch {}
  const normalized = record ? normalizeClaudeCliStreamJsonRecord(record) : undefined;
  const chars =
    discountedChars ??
    (normalized
      ? Math.max(normalized.line.length, rawLine.length - normalized.omittedRawChars)
      : rawLine.length);
  return { chars, countsFrame: rawLine.length - chars > UNCOUNTED_FRAME_MAX_UNCHARGED_CHARS };
}

export function frameBoundedCliJsonlChunk(
  state: { pending: string },
  chunk: string,
  onLine: (line: string) => boolean | void,
): boolean {
  for (let offset = 0; offset < chunk.length;) {
    const newlineIndex = chunk.indexOf("\n", offset);
    const lineEnd = newlineIndex === -1 ? chunk.length : newlineIndex;
    if (state.pending.length + (lineEnd - offset) > CLI_STREAM_JSON_DEFAULT_MAX_TURN_RAW_CHARS) {
      state.pending = "";
      return false;
    }
    state.pending += chunk.slice(offset, lineEnd);
    if (newlineIndex === -1) {
      return true;
    }
    const line = state.pending;
    state.pending = "";
    offset = newlineIndex + 1;
    if (onLine(line) === false) {
      return true;
    }
  }
  return true;
}

export function streamJsonOutputLimitErrorText(
  kind: "raw" | "line" | "lines",
  limit: number,
): string {
  if (kind === "line") {
    return `CLI JSONL line exceeded ${limit} characters; refusing to parse output.`;
  }
  if (kind === "lines") {
    return `CLI JSONL output exceeded ${limit} lines; refusing to parse output.`;
  }
  return `CLI JSONL output exceeded ${limit} characters; refusing to parse output.`;
}
