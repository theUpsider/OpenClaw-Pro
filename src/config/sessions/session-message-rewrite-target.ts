import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import {
  readSessionTranscriptRunId,
  resolveTerminalAssistantTranscriptRunId,
} from "../../sessions/transcript-events.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import type { AssistantRewriteTarget } from "./session-transcript-mutation.types.js";

export function matchesAssistantRewriteTarget(
  event: unknown,
  target: AssistantRewriteTarget,
): boolean {
  if (
    !isRecord(event) ||
    !isRecord(event.message) ||
    readSessionTranscriptRunId(event.message) !== target.runId
  ) {
    return false;
  }
  if (target.kind === "terminal-assistant") {
    return resolveTerminalAssistantTranscriptRunId(event.message, target.runId) !== undefined;
  }
  return (
    event.message.role === "assistant" &&
    readAssistantDisplayContent(event.message).some(
      (block) =>
        block.type === "text" &&
        typeof block.text === "string" &&
        splitMediaFromOutput(block.text).mediaUrls?.some((url) =>
          target.mediaUrls.includes(normalizeMediaReferenceForComparison(url)),
        ),
    )
  );
}
