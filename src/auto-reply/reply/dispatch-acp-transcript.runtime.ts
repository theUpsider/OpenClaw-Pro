// Bridges ACP transcript events into persisted OpenClaw session transcripts.
import { resolveAcpSessionCwd } from "@openclaw/acp-core/runtime/session-identifiers";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import {
  persistAcpTurnTranscript,
  prepareUnpersistedAcpTurnAssistant,
} from "../../agents/command/transcript-persistence.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { ReplyDispatchAssistantTranscript } from "../get-reply-options.types.js";

export async function persistAcpDispatchTranscript(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  expectedSessionId?: string;
  promptText: string;
  finalText: string;
  terminalOutcome: AgentRunTerminalOutcome;
  meta?: SessionAcpMeta;
  threadId?: string | number;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  assistantIdempotencyKey?: string;
  /** Stamped on the assistant row, so a Talk inbox recovery finds the run's answer. */
  runId?: string;
}): Promise<ReplyDispatchAssistantTranscript | undefined> {
  const promptText = params.promptText.trim();
  const finalText = params.finalText.trim();
  if (!promptText && !finalText) {
    return undefined;
  }

  const sessionAgentId = params.agentId;
  const storePath = resolveSessionStorePathCore(params.cfg.session?.store, {
    agentId: sessionAgentId,
  });
  let sessionEntry: Awaited<ReturnType<typeof readSessionEntryReadOnlyInWorker>>;
  let sessionId: string;
  try {
    sessionEntry = await readSessionEntryReadOnlyInWorker({
      agentId: sessionAgentId,
      sessionKey: params.sessionKey,
      storePath,
    });
    if (!sessionEntry?.sessionId) {
      throw new Error(`unknown ACP session key: ${params.sessionKey}`);
    }
    sessionId = sessionEntry.sessionId;
    if (params.expectedSessionId && sessionId !== params.expectedSessionId) {
      throw new Error("ACP transcript session changed before the turn could be persisted.");
    }
  } catch (error) {
    // The caller persists a turn once, so the run's preparer still sees an answer no session takes.
    prepareUnpersistedAcpTurnAssistant({ ...params, finalText });
    throw error;
  }

  const result = await persistAcpTurnTranscript({
    body: promptText,
    transcriptBody: promptText,
    finalText,
    terminalOutcome: params.terminalOutcome,
    sessionId,
    expectedSessionId: params.expectedSessionId,
    sessionKey: params.sessionKey,
    sessionEntry,
    storePath,
    sessionAgentId,
    threadId: params.threadId,
    sessionCwd: resolveAcpSessionCwd(params.meta) ?? process.cwd(),
    config: params.cfg,
    userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
    prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
    assistantIdempotencyKey: params.assistantIdempotencyKey,
    runId: params.runId,
  });
  if (result.kind === "session-rebound") {
    throw new Error("ACP transcript session changed before the turn could be persisted.");
  }
  return result.assistantTranscript && params.assistantIdempotencyKey
    ? {
        agentId: sessionAgentId,
        sessionId,
        sessionKey: params.sessionKey,
        storePath,
        messageId: result.assistantTranscript.messageId,
        anchor: result.assistantTranscript.anchor,
        idempotencyKey: params.assistantIdempotencyKey,
      }
    : undefined;
}
