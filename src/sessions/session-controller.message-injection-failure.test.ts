import { describe, expect, it } from "vitest";
import { SessionTranscriptWriterClaimReboundError } from "../config/sessions/session-transcript-writer-claim-error.js";
import { resolveReplyMessageInjectionFailure } from "./session-controller.message-injection-failure.js";

function wrappedRebound() {
  return new Error("queue_message_failed", {
    cause: new SessionTranscriptWriterClaimReboundError(),
  });
}

describe("resolveReplyMessageInjectionFailure with a target writer claim change", () => {
  it.each([
    ["direct", () => new SessionTranscriptWriterClaimReboundError()],
    ["wrapped", wrappedRebound],
  ])("rejects a %s pre-acceptance rebound as a stale run", (_name, error) => {
    expect(resolveReplyMessageInjectionFailure(error(), { accepted: false })).toEqual({
      status: "rejected",
      reason: "stale_run",
      errorMessage: "session writer claim changed before transcript persistence",
    });
  });

  it("keeps an accepted rebound indeterminate", () => {
    expect(resolveReplyMessageInjectionFailure(wrappedRebound(), { accepted: true })).toMatchObject(
      { status: "indeterminate" },
    );
  });

  it("fails instead of falling back when the source is no longer current", () => {
    const result = resolveReplyMessageInjectionFailure(wrappedRebound(), {
      accepted: false,
      assertCurrent: () => {
        throw new Error("source revoked");
      },
    });
    expect(result).toMatchObject({ status: "failed" });
  });

  it("leaves unrelated runtime errors unclassified", () => {
    expect(
      resolveReplyMessageInjectionFailure(new Error("runtime broke"), { accepted: false }),
    ).toBeUndefined();
  });
});
