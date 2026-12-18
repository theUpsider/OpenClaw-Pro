import { describe, expect, it } from "vitest";
import type { WorkerHelloOk } from "./schema/worker-admission.js";
import {
  type WorkerAdmissionResponseValidation,
  validateWorkerAdmissionResponseFrameTolerant,
} from "./worker-hello-tolerance.js";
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

/** Unwrap the hello payload of an accepted frame, so tests keep the typed view. */
function acceptedHello(validated: WorkerAdmissionResponseValidation): WorkerHelloOk {
  if (!validated.ok || !validated.frame.ok) {
    throw new Error("expected the tolerant validator to accept a hello frame");
  }
  return validated.frame.payload;
}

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
    const payload = acceptedHello(validated);
    expect(payload).not.toHaveProperty("futureHelloField");
    expect(payload).toMatchObject({ reportModelCalls: true });
  });

  it("ignores an unknown field nested inside the known policy object", () => {
    const frame = response(
      hello({ policy: { heartbeatIntervalMs: 15_000, maxPayload: 1_024, futurePolicyKey: true } }),
    );
    expect(validateWorkerAdmissionResponseFrame(frame)).toBe(false);
    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(true);
    expect(validated.ignoredKeys).toEqual(["policy.futurePolicyKey"]);
    expect(acceptedHello(validated).policy).toEqual({
      heartbeatIntervalMs: 15_000,
      maxPayload: 1_024,
    });
    // The parsed frame stays untouched; the Gateway's object is never mutated in place.
    expect(JSON.stringify(frame)).toContain("futurePolicyKey");
  });

  it("reports both ignored keys when the payload and its policy are extended", () => {
    const frame = response(
      hello({
        futureHelloField: "v2",
        policy: { heartbeatIntervalMs: 15_000, maxPayload: 1_024, futurePolicyKey: true },
      }),
    );
    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(true);
    expect(validated.ignoredKeys).toEqual(["futureHelloField", "policy.futurePolicyKey"]);
  });

  it("still rejects a malformed known field inside the policy object", () => {
    const frame = response(hello({ policy: { heartbeatIntervalMs: "15000", maxPayload: 1_024 } }));
    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.error).toContain("/payload/policy/heartbeatIntervalMs");
    }
  });

  it("reports the failing field with the value that arrived", () => {
    const validated = validateWorkerAdmissionResponseFrameTolerant(
      response(hello({ ownerEpoch: "1" })),
    );
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.error).toContain("/payload/ownerEpoch");
      expect(validated.error).toContain('(got "1")');
    }
  });

  it("reports the error branch of a rejected frame instead of the hello branch", () => {
    const frame = {
      type: "res",
      id: "admission-1",
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "worker admission rejected",
        details: { reason: "invalid-handshake", futureDetail: true },
      },
    };
    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.error).toContain("futureDetail");
      expect(validated.error).not.toContain("payload");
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
