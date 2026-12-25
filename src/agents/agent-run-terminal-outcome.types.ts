import type { AgentRunTerminalFacts } from "@openclaw/normalization-core/agent-run-terminal-outcome";

export type AgentRunTerminalOutcome = AgentRunTerminalFacts & {
  activeSteer?: {
    runId: string;
    status: "accepted" | "rejected" | "indeterminate";
    reason?: string;
  };
  error?: string;
  /** Watchdog stall classification carried from the owning reply operation. */
  recoveryClassification?: string;
  startedAt?: number;
  endedAt?: number;
};
