import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIntermediateAssistantTranscriptMessage } from "../../agents/embedded-agent-runner/message-visibility.js";
import { projectAgentHarnessTranscriptMessageForDisplay } from "../../agents/harness/transcript-visibility.js";
import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import { extractAssistantPhaseText } from "../../shared/chat-message-content.js";

export function isTalkAgentConsultFinalMessage(message: unknown): boolean {
  return (
    isRecord(message) &&
    message.role === "assistant" &&
    // The runner delivers the text of a reply cut off at its output limit, so it is the answer.
    (message.stopReason === "stop" ||
      (message.stopReason === "length" && Boolean(extractAssistantPhaseText(message)))) &&
    !isIntermediateAssistantTranscriptMessage(message) &&
    Array.isArray(message.content) &&
    !message.content.some((block) => isRecord(block) && block.type === "toolCall")
  );
}

// Spoken transcripts own the final Chat answer. Keep the consult's answer in
// audit/model history without hiding tool work, progress, or interrupted replies.
export const prepareTalkAgentConsultTranscript: PrepareAssistantTranscriptMessage = (message) =>
  projectAgentHarnessTranscriptMessageForDisplay({
    hidden: isTalkAgentConsultFinalMessage(message),
    message,
  });
