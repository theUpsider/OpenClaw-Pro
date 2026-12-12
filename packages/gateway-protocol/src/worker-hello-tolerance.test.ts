import { describe, expect, it } from "vitest";
import { validateWorkerAdmissionResponseFrameTolerant } from "./worker-hello-tolerance.js";
import { validateWorkerAdmissionResponseFrame } from "./worker-response-validators.js";

const hello = (overrides: Record<string, unknown> = {}) => ({
  type: "worker-hello-ok",
  environmentId: "worker-1",
  sessionId: null,
  ownerEpoch: 1,
  rpcSetVersion: 1,
  protocolFeatures: ["worker-heartbeat-v1"],
  credentialExpiresAtMs: 10_000,
  policy: { heartbeatIntervalMs: 15_000, maxPayload: 1_024 },
  ...overrides,
});
const response = (payload: unknown, id = "admission-1") => ({ type: "res", id, ok: true, payload });

describe("worker admission hello tolerance", () => {
  it("accepts the optional hello fields this schema announces", () => {
    const frame = response(hello({ reportModelCalls: true, observeToolAttempts: true }));
    expect(validateWorkerAdmissionResponseFrame(frame)).toBe(true);
    expect(validateWorkerAdmissionResponseFrameTolerant(frame)).toMatchObject({
      ok: true,
      ignoredKeys: [],
    });
  });

  it("ignores an unknown hello field instead of failing the admission", () => {
    const frame = response(hello({ reportModelCalls: true, futureHelloField: "v2" }));
    // The closed schema rejects the frame; the tolerant check drops only the unknown key.
    expect(validateWorkerAdmissionResponseFrame(frame)).toBe(false);
    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(true);
    expect(validated.ignoredKeys).toEqual(["futureHelloField"]);
    if (validated.ok) {
      expect(validated.frame.payload).not.toHaveProperty("futureHelloField");
      expect(validated.frame.payload).toMatchObject({ reportModelCalls: true });
    }
  });

  it("still rejects a malformed known hello field", () => {
    const frame = response(hello({ ownerEpoch: "1" }));
    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.error).toBeTruthy();
    }
  });

  it("still rejects a hello that is missing a required field", () => {
    const { policy: _policy, ...withoutPolicy } = hello();
    expect(validateWorkerAdmissionResponseFrameTolerant(response(withoutPolicy)).ok).toBe(false);
  });

  it("keeps error responses strictly validated", () => {
    const frame = {
      type: "res",
      id: "admission-1",
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "worker admission rejected",
        details: { reason: "invalid-handshake" },
        extra: 1,
      },
    };
    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(false);
    expect(validated.ignoredKeys).toEqual([]);
  });
});
