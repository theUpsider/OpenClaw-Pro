import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveLivePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { asNonArrayRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { definePluginEntry } from "./api.js";
import { registerWorkboardGatewayMethods, WorkboardStore } from "./runtime-api.js";
import { createWorkboardAutomationNudgeService } from "./src/automation-nudge.js";
import { createWorkboardChangeEventService } from "./src/change-events.js";
import { createWorkboardWorkerLivenessProbe } from "./src/claim-liveness.js";
import { registerWorkboardCommand } from "./src/command.js";
import {
  createWorkboardFileAccessHandler,
  createWorkboardFileAccessStore,
  parseWorkboardFileRoots,
  WORKBOARD_FILE_ACCESS_ROUTE_PATH,
} from "./src/file-access.js";
import {
  createWorkboardLifecycleService,
  readWorkboardLifecycleSessions,
  syncWorkboardSubagentEnded,
} from "./src/lifecycle-sync.js";
import { createWorkboardMoveWakeService } from "./src/move-wake.js";
import { resolveWorkboardOpenReviewEnabled } from "./src/openreview-sync.js";
import { resolveSessionsBoardToolReader } from "./src/sessions-board-visibility.js";
import { createWorkboardSessionsBoardService } from "./src/sessions-board.js";
import { resolveWorkboardSqliteWorkerModuleUrl } from "./src/sqlite-store-paths.js";
import { resolveWorkboardClassificationsLimit } from "./src/store-constants.js";
import { registerWorkboardStoreLifecycle } from "./src/store-lifecycle.js";
import { createWorkboardSessionsBoardTools } from "./src/tools-sessions-board.js";
import { createWorkboardTools } from "./src/tools.js";
import { readVoiceBoardBinding } from "./src/voice-board-binding.js";
import {
  guardWorkboardToolsForWorkspaceAccess,
  WORKBOARD_CARD_TOOL_NAMES,
  WORKBOARD_SESSIONS_BOARD_TOOL_NAMES,
} from "./src/workspace-access.js";

const log = createSubsystemLogger("workboard");

export default definePluginEntry({
  id: "workboard",
  name: "Workboard",
  description: "Dashboard workboard for agent-owned issues and sessions.",
  register(api) {
    // `maxClassifications` is operator configuration, read live so a change applies to
    // the next write without a plugin restart (mirrors the fileRoots read below).
    let lastInvalidClassificationsLimit: string | undefined;
    const readClassificationsLimit = (): number => {
      // The runtime config can be unprepared early in the lifecycle (and in
      // registration-only tests); fall back to the startup plugin config so the
      // default limit applies instead of failing the write.
      let pluginConfig: unknown;
      try {
        pluginConfig = resolveLivePluginConfigObject(
          // SAFETY: the SDK types the live config accessor as unknown; it yields the resolved OpenClawConfig.
          () => api.runtime.config.current() as OpenClawConfig,
          "workboard",
          api.pluginConfig,
        );
      } catch {
        pluginConfig = api.pluginConfig;
      }
      const raw = asNonArrayRecord(pluginConfig)?.maxClassifications;
      const { limit, invalid } = resolveWorkboardClassificationsLimit(raw);
      if (invalid !== undefined) {
        const key = typeof invalid === "string" ? invalid : JSON.stringify(invalid);
        if (key !== lastInvalidClassificationsLimit) {
          lastInvalidClassificationsLimit = key;
          log.warn(
            `workboard: ignoring invalid plugins.entries.workboard.config.maxClassifications ${key}; using ${limit}.`,
          );
        }
      }
      return limit;
    };
    api.registerCli(
      async ({ program }) => {
        const { registerWorkboardCli } = await import("./src/cli.js");
        registerWorkboardCli({
          program,
          withStore: async (action) => {
            const cliStore = WorkboardStore.openSqlite(
              resolveWorkboardSqliteWorkerModuleUrl(api.runtimeSource),
              { classificationLimit: readClassificationsLimit },
            );
            try {
              return await action(cliStore);
            } finally {
              await cliStore.close();
            }
          },
        });
      },
      {
        descriptors: [
          {
            name: "workboard",
            description: "Manage Workboard cards and worker dispatch",
            hasSubcommands: true,
          },
        ],
      },
    );
    if (api.registrationMode === "cli-metadata") {
      return;
    }
    const store = WorkboardStore.openSqlite(
      resolveWorkboardSqliteWorkerModuleUrl(api.runtimeSource),
      {
        lazy: api.registrationMode === "tool-discovery",
        classificationLimit: readClassificationsLimit,
      },
    );
    const resourceServices: Array<{ stop(): void | Promise<void> }> = [];
    registerWorkboardStoreLifecycle(api, store, async () => {
      await Promise.all(resourceServices.map(async (service) => await service.stop()));
    });
    const changeEvents = createWorkboardChangeEventService(store);
    resourceServices.push(changeEvents);
    const automationNudge = createWorkboardAutomationNudgeService({
      store,
    });
    resourceServices.push(automationNudge);
    const moveWake = createWorkboardMoveWakeService({ store, system: api.runtime.system });
    resourceServices.push(moveWake);
    const sessionsBoard = createWorkboardSessionsBoardService({
      store,
      gateway: api.runtime.gateway,
    });
    resourceServices.push(sessionsBoard);
    store.setWorkerLivenessProbe(createWorkboardWorkerLivenessProbe(api.runtime));
    const lifecycleSync = createWorkboardLifecycleService({
      store,
      worktrees: api.runtime.worktrees,
      readSessions: async (options) =>
        await readWorkboardLifecycleSessions(api.runtime.gateway, options),
      onMatched: automationNudge.nudge,
    });
    resourceServices.push(lifecycleSync);
    api.session.controls.registerControlUiDescriptor({
      surface: "tab",
      id: "workboard",
      label: "Workboard",
      placement: "route:workboard",
      icon: "workboard",
      group: "control",
      requiredScopes: ["operator.read"],
    });
    for (const [id, label, scope] of [
      ["board", "Workboard board", "operator.read"],
      ["card", "Workboard card", "operator.write"],
      ["mini", "Workboard summary", "operator.read"],
    ] as const) {
      api.session.controls.registerControlUiDescriptor({
        surface: "widget",
        id,
        label,
        requiredScopes: [scope],
      });
    }
    // File roots are operator configuration, read live so a reload needs no plugin restart.
    const fileAccessStore = createWorkboardFileAccessStore();
    const readFileRoots = () =>
      parseWorkboardFileRoots(
        resolveLivePluginConfigObject(
          () => api.runtime.config.current() as OpenClawConfig,
          "workboard",
          api.pluginConfig,
        ),
      );
    // The automatic OpenReview linking is operator configuration, read live like the file
    // roots above, so switching it off (or back on) needs no plugin restart.
    const readOpenReviewEnabled = (): boolean => {
      let pluginConfig: unknown;
      try {
        pluginConfig = resolveLivePluginConfigObject(
          // SAFETY: the SDK types the live config accessor as unknown; it yields the resolved OpenClawConfig.
          () => api.runtime.config.current() as OpenClawConfig,
          "workboard",
          api.pluginConfig,
        );
      } catch {
        pluginConfig = api.pluginConfig;
      }
      return resolveWorkboardOpenReviewEnabled(pluginConfig);
    };
    api.registerHttpRoute({
      path: WORKBOARD_FILE_ACCESS_ROUTE_PATH,
      auth: "plugin",
      match: "prefix",
      handler: createWorkboardFileAccessHandler(fileAccessStore),
    });
    registerWorkboardGatewayMethods({
      api,
      store,
      sessionsBoard,
      fileAccess: { store: fileAccessStore, roots: readFileRoots },
      openReview: { enabled: readOpenReviewEnabled },
    });
    registerWorkboardCommand({ api, store });
    for (const service of [changeEvents, automationNudge, moveWake, sessionsBoard, lifecycleSync]) {
      api.registerService(service);
    }
    api.on("gateway_start", (_event, context) => lifecycleSync.onGatewayStart(context.abortSignal));
    api.on("gateway_stop", () => lifecycleSync.onGatewayStop());
    api.on("subagent_ended", (event) =>
      store.runOperation(async () => {
        await syncWorkboardSubagentEnded({
          store,
          runtime: api.runtime,
          event,
          onMatched: automationNudge.nudge,
        });
      }),
    );
    api.agent.events.registerAgentEventSubscription({
      id: "workboard-run-settlement",
      streams: ["lifecycle"],
      phases: ["end", "error"],
      payload: "metadata",
      handle: (event) => lifecycleSync.onRunSettled(event),
    });
    api.registerTool(
      (context) =>
        guardWorkboardToolsForWorkspaceAccess(
          createWorkboardTools({
            context,
            store,
            gateway: api.runtime.gateway,
            openReviewEnabled: readOpenReviewEnabled,
            openReviewGateway: api.runtime.gateway,
          }),
          context,
        ),
      {
        names: [...WORKBOARD_CARD_TOOL_NAMES],
        optional: true,
      },
    );
    api.registerTool(
      {
        contextVersion: 2,
        create: (ctx) =>
          createWorkboardSessionsBoardTools({
            store,
            sessionsBoard,
            voiceBoard: readVoiceBoardBinding(ctx),
            resolveCaller: async () => ({
              assertCurrent: ctx.assertInvocationCurrent,
              canRead: await resolveSessionsBoardToolReader(ctx),
            }),
          }),
      },
      { names: [...WORKBOARD_SESSIONS_BOARD_TOOL_NAMES] },
    );
  },
});
