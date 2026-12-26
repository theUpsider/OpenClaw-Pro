import { vi } from "vitest";
import { getRuntimeConfigSnapshot as readRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";

const mocks = vi.hoisted(() => ({
  callGatewayMock: vi.fn(),
}));

export const { callGatewayMock } = mocks;

vi.mock("../commands/agent.js", () => ({ agentCommandFromIngress: vi.fn() }));
vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));
vi.mock("../config/config.js", () => ({
  getRuntimeConfig: () => ({
    session: {
      mainKey: "main",
      scope: "per-sender",
    },
    tools: {
      sessions: { visibility: "all" },
      agentToAgent: { enabled: true },
    },
  }),
  getRuntimeConfigSnapshot: () => readRuntimeConfigSnapshot(),
  resolveGatewayPort: () => 18789,
}));
