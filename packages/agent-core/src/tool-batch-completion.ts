import type { AssistantMessage } from "@openclaw/llm-core";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type {
  ExecutedToolCallOutcome,
  FinalizedToolCallEntry,
  ReadyPreparedToolCall,
  StartedToolCall,
} from "./agent-loop-tool-execution.js";
import type { ExecutedToolCallBatch } from "./agent-stream-response.js";
import { getInternalToolTurnInputScope } from "./internal-hooks.js";
import type { FinalizedToolCallOutcome } from "./tool-call-outcome.js";
import type { AgentLoopConfig } from "./types.js";

export function mergeToolExecutionFailure(
  current: ExecutedToolCallBatch["fatal"],
  error: unknown,
): NonNullable<ExecutedToolCallBatch["fatal"]> {
  if (!current) {
    return { error };
  }
  if (current.error === error) {
    return current;
  }
  let message = "Tool execution failed";
  try {
    message = coerceErrorMessage(current.error);
  } catch {}
  return { error: new AggregateError([current.error, error], message, { cause: current.error }) };
}

export function mergeRejectedToolOutcomes(
  primary: ExecutedToolCallBatch["fatal"],
  outcomes: readonly PromiseSettledResult<unknown>[],
): ExecutedToolCallBatch["fatal"] {
  let failure = primary;
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      failure = mergeToolExecutionFailure(failure, outcome.reason);
    }
  }
  return failure;
}

export async function drainToolCallGroup(
  started: readonly StartedToolCall[],
  entries: readonly FinalizedToolCallEntry[],
  primary: ExecutedToolCallBatch["fatal"],
  settle: (call: StartedToolCall, outcome: ExecutedToolCallOutcome) => Promise<void>,
  disposeEntry: (entry: ReadyPreparedToolCall) => void = (entry) => entry.execution.dispose(),
  settleRejected?: (call: StartedToolCall, reason: unknown) => Promise<void>,
): Promise<ExecutedToolCallBatch["fatal"]> {
  let failure: ExecutedToolCallBatch["fatal"];
  if (started.length > 0) {
    const orderedStarted = started.toSorted((left, right) => left.index - right.index);
    const outcomes = await Promise.allSettled(orderedStarted.map((call) => call.outcome));
    for (let index = 0; index < outcomes.length; index++) {
      const outcome = outcomes[index];
      const call = orderedStarted[index];
      if (!outcome || !call) {
        continue;
      }
      if (outcome.status === "rejected") {
        failure = mergeToolExecutionFailure(failure ?? primary, outcome.reason);
        if (settleRejected) {
          try {
            await settleRejected(call, outcome.reason);
          } catch (error) {
            failure = mergeToolExecutionFailure(failure ?? primary, error);
          }
        }
      } else {
        try {
          await settle(call, outcome.value);
        } catch (error) {
          failure = mergeToolExecutionFailure(failure ?? primary, error);
        }
      }
    }
  }
  for (const entry of entries) {
    if ("kind" in entry) {
      try {
        disposeEntry(entry);
      } catch (error) {
        failure = mergeToolExecutionFailure(failure ?? primary, error);
      }
    }
  }
  return failure;
}

export function resolveToolBatchTermination(finalizedCalls: FinalizedToolCallOutcome[]) {
  const terminalToolCallIds = finalizedCalls
    .filter((finalized) => finalized.result.terminate === true)
    .map((finalized) => finalized.toolCall.id);
  return {
    terminate: finalizedCalls.length > 0 && terminalToolCallIds.length === finalizedCalls.length,
    terminalToolCallIds,
  };
}

export function combineExecutedToolBatches(
  config: Pick<AgentLoopConfig, "completesToolTurn">,
  message: AssistantMessage,
  batches: readonly ExecutedToolCallBatch[],
): ExecutedToolCallBatch {
  const messages = batches.flatMap((batch) => batch.messages);
  const terminalToolCallIds = batches.flatMap((batch) => batch.terminalToolCallIds);
  let fatal: ExecutedToolCallBatch["fatal"];
  for (const batch of batches) {
    if (batch.fatal) {
      fatal = mergeToolExecutionFailure(fatal, batch.fatal.error);
    }
  }
  const complete = config.completesToolTurn;
  let completesToolTurn: boolean;
  try {
    completesToolTurn =
      complete?.({
        message,
        toolResults: messages,
        terminalToolCallIds: new Set(terminalToolCallIds),
        inputScope: getInternalToolTurnInputScope(complete),
      }) === true;
  } catch (error) {
    throw mergeToolExecutionFailure(fatal, error).error;
  }
  const terminate = batches.every((batch) => batch.terminate) || completesToolTurn;
  const repeatStop = batches.find((batch) => batch.repeatStop)?.repeatStop;
  return {
    messages,
    terminalToolCallIds,
    steeringMessages: [...new Set(batches.flatMap((batch) => batch.steeringMessages))],
    terminate,
    ...(repeatStop ? { repeatStop } : {}),
    fatal,
  };
}
