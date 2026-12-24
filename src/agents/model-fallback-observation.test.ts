import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelFallbackDecisionParams } from "./model-fallback-observation.js";

const loggerMocks = vi.hoisted(() => ({ isEnabled: vi.fn(() => true), warn: vi.fn() }));

// mock-isolation: Capture diagnostic payloads without writing to the process logger.
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({
    ...loggerMocks,
    child: () => loggerMocks,
  }),
}));

import { FailoverError } from "./failover-error.js";
import { IsolatedCompletionError } from "./isolated-completion-error.js";
import { recordFailedCandidateAttempt } from "./model-fallback-attempt.js";
import { logModelFallbackDecision } from "./model-fallback-observation.js";

let activeSessionId = "session-0";
let testSequence = 0;
const primary = { provider: "modelstudio", model: "glm-5" };
const fallback = { provider: "minimax", model: "MiniMax-M2.7-highspeed" };

function logFailure(overrides: Partial<ModelFallbackDecisionParams>) {
  return logModelFallbackDecision({
    decision: "candidate_failed",
    runId: "run-1",
    sessionId: activeSessionId,
    requestedProvider: primary.provider,
    requestedModel: primary.model,
    candidate: { ...primary, routeOrigin: "requested", routeResolution: "raw" },
    attempt: 1,
    reason: "auth",
    status: 401,
    code: "invalid_token",
    error: "HTTP 401: invalid access token or token expired",
    nextCandidate: { ...fallback, routeOrigin: "configured-fallback", routeResolution: "resolved" },
    ...overrides,
  });
}

function loggedPayloads(): Array<Record<string, unknown>> {
  return loggerMocks.warn.mock.calls.map(([, payload]) => payload as Record<string, unknown>);
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-06-16T00:00:00Z") });
  activeSessionId = `session-${++testSequence}`;
  loggerMocks.isEnabled.mockReturnValue(true);
  loggerMocks.warn.mockClear();
});

afterEach(() => vi.useRealTimers());

it.each(["candidate_failed", "candidate_succeeded"] as const)(
  "keeps %s error details in the returned step, not routine diagnostics",
  (decision) => {
    const marker = "synthetic-private-tool-output";
    const step = logFailure({
      decision,
      error: marker,
      previousAttempts: [{ provider: "prior", model: "prior", error: marker, reason: "auth" }],
    });
    expect(step?.fallbackStepFromFailureDetail).toBe(marker);
    expect(loggerMocks.warn).toHaveBeenCalled();
    expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain(marker);
    expect(loggedPayloads()[0]).toMatchObject({ status: 401, code: "invalid_token" });
  },
);

it("coalesces duplicate auth failures while preserving fallback step fields", () => {
  const firstStep = logFailure({ runId: "run-1" });
  const secondStep = logFailure({ runId: "run-2" });
  const thirdStep = logFailure({ runId: "run-3" });

  expect(firstStep).toMatchObject({
    fallbackStepFromModel: "modelstudio/glm-5",
    fallbackStepToModel: "minimax/MiniMax-M2.7-highspeed",
    fallbackStepFromFailureReason: "auth",
  });
  expect([secondStep, thirdStep]).toEqual([firstStep, firstStep]);
  expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
  expect(loggedPayloads()[0]).toMatchObject({
    candidateRouteOrigin: "requested",
    candidateRouteResolution: "raw",
    nextCandidateRouteOrigin: "configured-fallback",
    nextCandidateRouteResolution: "resolved",
  });

  vi.advanceTimersByTime(30_000);
  logFailure({ runId: "run-4" });

  expect(loggerMocks.warn).toHaveBeenCalledTimes(2);
  expect(loggedPayloads()[1]).toMatchObject({ suppressedDuplicateCount: 2 });
  expect(String(loggedPayloads()[1]?.consoleMessage)).toContain("2 duplicates suppressed");
});

it("keeps no-session runs visible by scoping coalescing to the run id", () => {
  logFailure({ sessionId: undefined, runId: "run-1" });
  logFailure({ sessionId: undefined, runId: "run-2" });

  expect(loggerMocks.warn).toHaveBeenCalledTimes(2);
});

it("names the auth profile in the fallback step transition", () => {
  const step = logFailure({
    candidate: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      profile: "anthropic:personal",
      routeOrigin: "requested",
      routeResolution: "resolved",
    },
    nextCandidate: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      profile: "anthropic:work",
      routeOrigin: "configured-fallback",
      routeResolution: "resolved",
    },
  });

  expect(step).toMatchObject({
    fallbackStepFromModel: "anthropic/claude-opus-5-5@anthropic:personal",
    fallbackStepToModel: "anthropic/claude-opus-5-5@anthropic:work",
  });
});

function logFailedCandidate(error: unknown) {
  recordFailedCandidateAttempt({
    attempts: [],
    candidate: primary,
    error,
    sessionId: activeSessionId,
    attempt: 1,
    total: 2,
    nextCandidate: fallback,
    isPrimary: true,
    requestedModelMatched: true,
    fallbackConfigured: true,
  });
  return loggedPayloads()[0];
}

it("explains an OpenClaw failure with a short redacted detail", () => {
  const secret = "sk-proj-syntheticSecretValue1234567890abcdef";
  const payload = logFailedCandidate(
    Object.assign(
      new Error(
        `Prepared request requires an owned relay\nAuthorization: Bearer ${secret} ${"x".repeat(500)}`,
      ),
      { code: "OPENCLAW_SYNTHETIC_RELAY_UNAVAILABLE" },
    ),
  );

  expect(payload?.errorDetail).toContain("Prepared request requires an owned relay");
  expect(String(payload?.errorDetail).length).toBeLessThanOrEqual(200);
  expect(payload?.consoleMessage).toContain("code=OPENCLAW_SYNTHETIC_RELAY_UNAVAILABLE detail=");
  expect(payload?.consoleMessage).not.toContain("\n");
  expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain(secret);
});

it("explains a refused isolated completion", () => {
  const message = "Agent harness synthetic does not support isolated completion.";
  expect(logFailedCandidate(new IsolatedCompletionError("unsupported", message))).toMatchObject({
    code: "unsupported",
    errorDetail: message,
  });
});

const userContent = "synthetic private question about the garden";
const providerText = `Input "${userContent}" was not accepted`;
it.each([
  [
    "classified response",
    new FailoverError(providerText, {
      reason: "server_error",
      status: 502,
      code: "upstream_error",
      rawError: `502 {"error":{"type":"server_error","message":${JSON.stringify(providerText)}}}`,
    }),
    ["reason=server_error", "providerErrorType=server_error", "status=502", "code=upstream_error"],
  ],
  [
    "unclassified response body",
    new Error(`{"error":{"type":"odd_error","message":${JSON.stringify(providerText)}}}`),
    ["reason=unknown", "providerErrorType=odd_error"],
  ],
  ["unclassified bare text", new Error(providerText), ["reason=unknown"]],
  [
    "unclassified coded error",
    Object.assign(new Error(providerText), { code: "odd_code" }),
    ["reason=unknown", "code=odd_code"],
  ],
  [
    "rejected isolated output",
    new IsolatedCompletionError("output-rejected", providerText),
    ["reason=unknown", "code=output-rejected"],
  ],
  [
    "unavailable isolated runtime",
    new IsolatedCompletionError("runtime-unavailable", providerText),
    ["reason=unknown", "code=runtime-unavailable"],
  ],
  [
    "OpenClaw wrapper around a provider error",
    Object.assign(new Error(providerText, { cause: new Error(providerText) }), {
      code: "OPENCLAW_SYNTHETIC_WRAPPER",
    }),
    ["reason=unknown", "code=OPENCLAW_SYNTHETIC_WRAPPER"],
  ],
])("keeps provider text out of the log for a %s", (_label, error, fields) => {
  const payload = logFailedCandidate(error);
  expect(payload?.errorDetail).toBeUndefined();
  for (const field of fields) {
    expect(payload?.consoleMessage).toContain(field);
  }
  expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain(userContent);
});
