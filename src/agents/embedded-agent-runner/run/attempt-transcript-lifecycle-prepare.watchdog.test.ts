import { afterEach, expect, it, vi } from "vitest";
import { diagnosticLogger } from "../../../logging/diagnostic-runtime.js";
import { createReplyOperation } from "../../../sessions/session-controller.operation.js";
import { logReplyWatchdog } from "../../../sessions/session-controller.watchdog-step.js";
import { prepareEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle-prepare.js";

afterEach(() => vi.restoreAllMocks());

it("names transcript persistence as the watchdog wait point during a transcript write", async () => {
  const operation = createReplyOperation({
    sessionKey: "agent:main:transcript-persist",
    sessionId: "transcript-persist",
    resetTriggered: false,
  });
  const warn = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
  const progress = vi.spyOn(operation.watchdog, "progress");
  try {
    operation.setPhase("running");
    const prepared = await prepareEmbeddedAttemptTranscriptLifecycle({
      attempt: {
        config: {},
        runId: "transcript-persist",
        replyOperation: operation,
        sessionId: "transcript-persist",
        sessionFile: "agent:main:transcript-persist",
        sessionKey: "agent:main:transcript-persist",
        sessionPersistence: "detached" as const,
        sessionTarget: {
          agentId: "main",
          sessionId: "transcript-persist",
          sessionKey: "agent:main:transcript-persist",
          storePath: "/tmp/transcript-persist-unused.sqlite",
        },
      },
      runAbortController: new AbortController(),
      externalAbortController: { arm() {}, async throwIfFiredAfterPrepCleanup() {} },
    });
    try {
      await prepared.withOwnedTranscriptWrite(async () => {
        expect(progress).toHaveBeenCalledWith("transport", "session_write:transcript_persist");
        logReplyWatchdog(operation, { action: "observe", reason: "test" });
      });
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("step=transcript-persist"));
      expect(warn).toHaveBeenLastCalledWith(
        expect.stringContaining("lastProgress=session_write:transcript_persist"),
      );
    } finally {
      await prepared.transcriptLifecycle.dispose();
    }
  } finally {
    warn.mockRestore();
    operation.complete();
  }
});
