import { afterEach, expect, it, vi } from "vitest";
import type { HelloOk } from "../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readConfiguredParsedLogTail } from "../logging/log-tail.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { getFreePort } from "../test-utils/ports.js";
import { GatewayClient } from "./client.js";
import { startGatewayServer } from "./server.js";

type ConfigSnapshot = { hash: string; config: OpenClawConfig };
type AgentsListResult = {
  teams?: Array<{ id: string; label: string; icon?: string; order: number; parent?: string }>;
  agents: Array<{ id: string; team?: string; pickerHidden?: boolean }>;
};

const TOKEN = "agent-teams-config-synthetic-token";
let state: OpenClawTestState | undefined;
let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
let client: GatewayClient | undefined;

afterEach(async () => {
  await client?.stopAndWait();
  client = undefined;
  await server?.close();
  server = undefined;
  await flushLogger();
  await state?.cleanup();
  state = undefined;
  resetLogger();
  clearPluginMetadataLifecycleCaches();
});

it("round-trips agent teams through the real config API and agents.list", async () => {
  state = await createOpenClawTestState({
    label: "agent-teams-config",
    env: {
      OPENCLAW_GATEWAY_TOKEN: undefined,
      OPENCLAW_GATEWAY_PASSWORD: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    },
  });
  setLoggerOverride({
    file: state.path("gateway.log"),
    level: "info",
    consoleLevel: "silent",
  });
  await state.writeConfig({
    gateway: { mode: "local", bind: "loopback" },
    logging: { level: "silent", consoleLevel: "silent" },
    agents: {
      ownership: "explicit",
      entries: { main: {}, worker: { picker: { hidden: true } } },
    },
  });
  const port = await getFreePort();
  const hotReloadRecovery = vi.fn(() => ({ status: "emitted" as const }));
  server = await startGatewayServer(port, {
    auth: { mode: "token", token: TOKEN },
    controlUiEnabled: false,
    hotReloadRecovery,
  });
  const connected = createDeferredCore<HelloOk>();
  client = new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    token: TOKEN,
    clientName: "gateway-client",
    clientVersion: "1.0.0",
    platform: "test",
    mode: "backend",
    deviceIdentity: null,
    scopes: ["operator.admin"],
    hostDeps: {
      loadDeviceAuthToken: () => null,
      storeDeviceAuthToken: () => {},
      clearDeviceAuthToken: () => {},
    },
    onHelloOk: (hello) => connected.resolve(hello),
    onConnectError: (error) => connected.reject(error),
  });
  client.start();
  await connected.promise;
  await server.startupSettled;

  const before = await client.request<ConfigSnapshot>("config.get", {});
  try {
    await client.request("config.patch", {
      baseHash: before.hash,
      raw: JSON.stringify({
        agents: {
          teams: [
            { id: "haus", label: "Haus", order: 0 },
            { id: "entwicklung", label: "Entwicklung", icon: "🛠️", order: 1, parent: "haus" },
          ],
          entries: {
            main: { team: "haus" },
            worker: { team: "entwicklung", picker: { hidden: true } },
          },
        },
      }),
    });
  } catch (error) {
    await flushLogger();
    const tail = await readConfiguredParsedLogTail({
      limit: 20,
      maxBytes: 64 * 1024,
      filter: ({ subsystem }) => subsystem === "gateway/reload",
    });
    throw new Error(`${String(error)}\n${tail.lines.map((line) => line.message).join("\n")}`, {
      cause: error,
    });
  }

  const after = await client.request<ConfigSnapshot>("config.get", {});
  expect(after.config.agents?.teams).toEqual([
    { id: "haus", label: "Haus", order: 0 },
    { id: "entwicklung", label: "Entwicklung", icon: "🛠️", order: 1, parent: "haus" },
  ]);
  expect(after.config.agents?.entries?.main).toMatchObject({ team: "haus" });
  expect(after.config.agents?.entries?.worker).toMatchObject({
    team: "entwicklung",
    picker: { hidden: true },
  });

  const listed = await client.request<AgentsListResult>("agents.list", {});
  expect(listed.teams).toEqual([
    { id: "haus", label: "Haus", order: 0 },
    { id: "entwicklung", label: "Entwicklung", icon: "🛠️", order: 1, parent: "haus" },
  ]);
  expect(listed.agents.find((agent) => agent.id === "main")).toMatchObject({ team: "haus" });
  expect(listed.agents.find((agent) => agent.id === "worker")).toMatchObject({
    team: "entwicklung",
    pickerHidden: true,
  });

  await expect(
    client.request("config.patch", {
      baseHash: after.hash,
      raw: JSON.stringify({ agents: { entries: { main: { team: "missing" } } } }),
    }),
  ).rejects.toThrow(/unknown team/);
  expect((await client.request<ConfigSnapshot>("config.get", {})).hash).toBe(after.hash);
  expect(hotReloadRecovery).not.toHaveBeenCalled();
});
