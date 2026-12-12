import { describe, expect, it } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import {
  type WorkerAdmissionResponseFrame,
  type WorkerConnectParams,
  type WorkerHelloOk,
  WORKER_PROTOCOL_FEATURES,
  WORKER_RPC_SET_VERSION,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { WorkerAdmissionResponseValidation } from "../../packages/gateway-protocol/src/worker-hello-tolerance.js";
import {
  describeAdmissionMismatch,
  describeAdmissionRejection,
} from "./worker-connection-admission.js";

const CONNECT_PARAMS: WorkerConnectParams = {
  minProtocol: 1,
  maxProtocol: 1,
  client: {
    id: GATEWAY_CLIENT_IDS.WORKER,
    version: "admission-diagnostics-test",
    platform: process.platform,
    mode: GATEWAY_CLIENT_MODES.WORKER,
  },
  role: "worker",
  admission: {
    environmentId: "environment-1",
    credential: "credential-1",
    ownerEpoch: 1,
    rpcSetVersion: WORKER_RPC_SET_VERSION,
    handshake: {
      bundleHash: "a".repeat(64),
      openclawVersion: "admission-diagnostics-test",
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    },
    sessionId: "session-1",
    runId: "run-1",
  },
};

function hello(overrides: Partial<WorkerHelloOk> = {}): WorkerHelloOk {
  return {
    type: "worker-hello-ok",
    environmentId: CONNECT_PARAMS.admission.environmentId,
    sessionId: CONNECT_PARAMS.admission.sessionId,
    ownerEpoch: CONNECT_PARAMS.admission.ownerEpoch,
    rpcSetVersion: CONNECT_PARAMS.admission.rpcSetVersion,
    protocolFeatures: [...CONNECT_PARAMS.admission.handshake.protocolFeatures],
    credentialExpiresAtMs: 10_000,
    policy: { heartbeatIntervalMs: 60_000, maxPayload: 1_024 },
    ...overrides,
  };
}

function responseFrame(
  id: string,
  overrides: Partial<WorkerHelloOk> = {},
): WorkerAdmissionResponseFrame {
  return { type: "res", id, ok: true, payload: hello(overrides) };
}

const accepted = (
  frame: WorkerAdmissionResponseFrame,
  ignoredKeys: readonly string[] = [],
): WorkerAdmissionResponseValidation => ({ ok: true, frame, ignoredKeys });

describe("worker admission diagnostics", () => {
  describe("describeAdmissionRejection", () => {
    it("passes a validation problem through unchanged", () => {
      const validated: WorkerAdmissionResponseValidation = {
        ok: false,
        ignoredKeys: [],
        error: "/payload/ownerEpoch must be integer",
      };
      expect(describeAdmissionRejection(validated, "admission-1")).toBe(
        "/payload/ownerEpoch must be integer",
      );
    });

    it("reports nothing when the frame is valid and its id matches the request", () => {
      expect(
        describeAdmissionRejection(accepted(responseFrame("admission-1")), "admission-1"),
      ).toBeUndefined();
    });

    it("names the field, the expected id and the id the Gateway answered with", () => {
      expect(
        describeAdmissionRejection(accepted(responseFrame("admission-2")), "admission-1"),
      ).toBe('id expected "admission-1" got "admission-2"');
    });
  });

  describe("describeAdmissionMismatch", () => {
    it("reports the field, the expected value and the value the Gateway announced", () => {
      expect(describeAdmissionMismatch(CONNECT_PARAMS, hello({ ownerEpoch: 2 }))).toBe(
        "ownerEpoch expected 1 got 2",
      );
    });

    it("quotes a string delta so an empty or padded value stays visible", () => {
      expect(describeAdmissionMismatch(CONNECT_PARAMS, hello({ sessionId: " session-1" }))).toBe(
        'sessionId expected "session-1" got " session-1"',
      );
    });

    it("names the features the hello is missing and the ones it added", () => {
      const expected = CONNECT_PARAMS.admission.handshake.protocolFeatures;
      const mismatch = describeAdmissionMismatch(
        CONNECT_PARAMS,
        hello({ protocolFeatures: [...expected.slice(0, -1), "worker-future-v1"] }),
      );
      expect(mismatch).toContain(`protocolFeatures missing from the hello: ${expected.at(-1)}`);
      expect(mismatch).toContain("protocolFeatures not in the launch descriptor: worker-future-v1");
      expect(mismatch).not.toContain("protocolFeatures count");
    });

    it("reports a feature count delta with expectation and reality", () => {
      const expected = CONNECT_PARAMS.admission.handshake.protocolFeatures;
      expect(
        describeAdmissionMismatch(CONNECT_PARAMS, hello({ protocolFeatures: expected.slice(1) })),
      ).toContain(`protocolFeatures count expected ${expected.length} got ${expected.length - 1}`);
    });

    it("reports a matching hello as free of field deltas", () => {
      expect(describeAdmissionMismatch(CONNECT_PARAMS, hello())).toBe("no field delta found");
    });
  });
});
