import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createWorkboardSqliteTestStore } from "../../extensions/workboard/src/test/sqlite-store.js";
import { createWorkboardTools } from "../../extensions/workboard/src/tools.js";
import type { AnyAgentTool } from "../../src/agents/tools/common.js";
import { toolsInvokeHandlers } from "../../src/gateway/server-methods/tools-invoke.js";
import { handleToolsInvokeHttpRequest } from "../../src/gateway/tools-invoke-http.js";
import {
  createToolsInvokeHttpTestServer,
  withToolsInvokeTestState,
} from "../../src/gateway/tools-invoke-http.test-support.js";

const runtime = vi.hoisted(() => ({
  tools: [] as AnyAgentTool[],
  authorize: vi.fn(async () => ({ ok: true, method: "token" })),
}));

// mock-isolation: Runtime config is injected so no real config is loaded.
vi.mock("../../src/config/config.js", () => ({
  getRuntimeConfig: () => ({ agents: { entries: { main: {} } } }),
}));
// mock-isolation: Runtime config IO is injected so no real config owner is started.
vi.mock("../../src/config/io.js", () => ({
  getRuntimeConfig: () => ({ agents: { entries: { main: {} } } }),
}));
// mock-isolation: HTTP connect authorization is faked; only the claim envelope is under test.
vi.mock("../../src/gateway/auth.js", () => ({ authorizeHttpGatewayConnect: runtime.authorize }));
// mock-isolation: The registry is reduced to the real Workboard tools.
vi.mock("../../src/agents/openclaw-tools.js", () => ({
  createOpenClawToolsAsync: async () => runtime.tools,
}));
// mock-isolation: No plugin hooks participate in this contract.
vi.mock("../../src/agents/agent-tools.before-tool-call.js", () => ({
  runBeforeToolCallHook: async ({ params }: { params: Record<string, unknown> }) => ({
    blocked: false as const,
    params,
  }),
}));

let port = 0;
const server = createToolsInvokeHttpTestServer({ handleToolsInvoke: handleToolsInvokeHttpRequest });

beforeAll(async () => {
  port = await server.listen();
  server.resetContext();
});

afterAll(() => server.close());

it("reports a full owner slot on claim as a readable refusal through tools.invoke", async () => {
  await withToolsInvokeTestState({ label: "workboard-owner-limit" }, async () => {
    const store = createWorkboardSqliteTestStore();
    runtime.tools = createWorkboardTools({ store, context: { agentId: "main" } });
    await store.create({ title: "Active", status: "running", agentId: "main" });
    const queued = await store.create({ title: "Queued", status: "ready", agentId: "main" });

    const response = await fetch(`http://127.0.0.1:${port}/tools/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-openclaw-scopes": "operator.write" },
      body: JSON.stringify({
        name: "workboard_claim",
        sessionKey: "main",
        args: { id: queued.id },
      }),
    });

    const message =
      "Owner main already has active Workboard work. Active: 1, limit: 1. Claim this card after a slot frees.";
    expect(await response.json()).toEqual({ ok: false, error: { type: "tool_error", message } });
    expect(response.status).toBe(400);

    // The Gateway RPC is what CLI-based controllers read. It labels every tool
    // error `internal_error`; the refusal is only distinguishable by its message.
    const respond = vi.fn();
    await toolsInvokeHandlers["tools.invoke"]!({
      req: { method: "tools.invoke" },
      params: { name: "workboard_claim", sessionKey: "main", args: { id: queued.id } },
      respond,
      context: { getRuntimeConfig: () => ({ agents: { entries: { main: {} } } }) },
      client: { connect: { scopes: ["operator.write"] } },
    } as unknown as Parameters<(typeof toolsInvokeHandlers)["tools.invoke"]>[0]);
    expect(respond).toHaveBeenCalledWith(
      true,
      { ok: false, toolName: "workboard_claim", error: { code: "internal_error", message } },
      undefined,
    );
    await expect(store.get(queued.id)).resolves.toMatchObject({ status: "ready" });
  });
});
