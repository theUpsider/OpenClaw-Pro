import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { vi } from "vitest";
import * as tolerance from "../../packages/gateway-protocol/src/worker-hello-tolerance.js";
import * as validators from "../../packages/gateway-protocol/src/worker-response-validators.js";

export function installLegacyAdmissionValidator() {
  const strict = validators.validateWorkerAdmissionResponseFrame;
  const legacy = vi
    .spyOn(validators, "validateWorkerAdmissionResponseFrame")
    .mockImplementation((data) => {
      if (
        isRecord(data) &&
        isRecord(data.payload) &&
        isRecord(data.payload.toolSurface) &&
        isRecord(data.payload.toolSurface.policy) &&
        Object.hasOwn(data.payload.toolSurface.policy, "pathScopePolicy")
      ) {
        return false;
      }
      return strict(data);
    });
  Object.assign(legacy, { errors: [] });
  const tolerant = tolerance.validateWorkerAdmissionResponseFrameTolerant;
  const admission = vi
    .spyOn(tolerance, "validateWorkerAdmissionResponseFrameTolerant")
    .mockImplementation((data) => {
      const result = tolerant(data);
      if (result.ok && result.ignoredKeys.includes("payload.toolSurface.policy.pathScopePolicy")) {
        return { ok: false, ignoredKeys: [] };
      }
      return result;
    });
  return {
    admission,
    [Symbol.dispose]() {
      admission.mockRestore();
      legacy.mockRestore();
    },
  };
}

export function toolSurfaceWithPathScopePolicy(): Record<string, unknown> {
  return {
    generation: "1",
    presentation: {
      codeMode: {
        enabled: true,
        executor: "node",
        mode: "only",
        timeoutMs: 60_000,
        memoryLimitBytes: 67_108_864,
        maxOutputBytes: 262_144,
        maxSnapshotBytes: 262_144,
        maxPendingToolCalls: 4,
        snapshotTtlSeconds: 300,
        searchDefaultLimit: 5,
        maxSearchLimit: 20,
      },
      toolSearch: { enabled: false, mode: "tools", searchDefaultLimit: 5, maxSearchLimit: 20 },
      forceDirectMessageTool: false,
    },
    tools: [
      {
        id: "read",
        execution: "placement",
        definition: { name: "read", label: "Read", description: "reads a file", parameters: {} },
      },
    ],
    policy: {
      workspaceOnly: true,
      readOnly: false,
      applyPatchEnabled: true,
      applyPatchWorkspaceOnly: true,
      imageSanitization: {},
      pathScopePolicy: {
        entries: [{ path: "/workspace/project", mode: "deny+conceal" }],
        allowExecWithEntries: true,
        unresolvedModel: false,
      },
    },
  };
}
