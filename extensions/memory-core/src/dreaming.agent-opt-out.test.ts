import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { listDirectoryTreeStrict } from "openclaw/plugin-sdk/file-access-runtime";
import {
  listMemoryArtifactProvenance,
  resolveSessionTranscriptsDirForAgent,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { MEMORY_DREAMING_SYSTEM_EVENT_TEXT } from "openclaw/plugin-sdk/memory-core-host-status";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DreamingCompletion } from "./dreaming-narrative.js";
import { registerShortTermPromotionDreaming } from "./dreaming.js";
import { recordShortTermRecalls } from "./short-term-promotion.js";
import {
  configureMemoryCoreDreamingStateForTests,
  createMemoryCoreTestHarness,
  shortTermTestState,
} from "./test-helpers.js";

vi.mock("openclaw/plugin-sdk/memory-core-host-runtime-core", { spy: true });

const { createTempWorkspace } = createMemoryCoreTestHarness();
const NOW_MS = Date.parse("2026-04-05T10:00:00.000Z");
const DAY = "2026-04-05";
type CompletionInput = Parameters<DreamingCompletion["complete"]>[0];
type Agents = Record<string, { workspace: string; memory?: { dreaming?: { enabled?: boolean } } }>;

const off = { dreaming: { enabled: false } };
const on = { dreaming: { enabled: true } };

beforeEach(async () => {
  const stateDir = await createTempWorkspace("dreaming-opt-out-state-");
  vi.stubEnv("OPENCLAW_TEST_FAST", "1");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  clearRuntimeConfigSnapshot();
  await configureMemoryCoreDreamingStateForTests();
  vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
  vi.mocked(listMemoryArtifactProvenance).mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
});

async function createWorkspaceWithNote(label: string) {
  const dir = await createTempWorkspace(`dreaming-opt-out-${label}-`);
  await fs.mkdir(path.join(dir, "memory"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "memory", `${DAY}.md`),
    `# ${DAY}\n\n- Keep the ${label} backups in encrypted cold storage.\n`,
  );
  return dir;
}

async function seedSession(agentId: string, text: string) {
  const sessionsDir = resolveSessionTranscriptsDirForAgent(agentId);
  const identity = {
    agentId,
    sessionKey: `agent:${agentId}:chat:one`,
    storePath: path.join(sessionsDir, "sessions.json"),
  };
  const registration = {
    ...identity,
    entry: { sessionId: `${agentId}-session`, updatedAt: NOW_MS },
  };
  await fs.mkdir(sessionsDir, { recursive: true });
  await upsertSessionEntry(registration);
  await appendSessionTranscriptMessageByIdentity({
    ...identity,
    sessionId: `${agentId}-session`,
    message: {
      role: "user",
      content: text,
      __openclaw: { senderIsOwner: true },
      timestamp: NOW_MS - 60_000,
    },
  });
  await upsertSessionEntry(registration);
}

async function listFiles(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const { relativePath, dirent } of await listDirectoryTreeStrict(dir)) {
    if (dirent.isFile()) {
      files[path.normalize(relativePath)] = await fs.readFile(path.join(dir, relativePath), "utf8");
    }
  }
  return files;
}

async function sweep(entries: Agents, trigger: { agentId: string; workspaceDir: string }) {
  const config: OpenClawConfig = {
    agents: { defaults: { userTimezone: "UTC", timeoutSeconds: 180 }, entries },
    plugins: {
      entries: {
        "memory-core": {
          config: {
            dreaming: {
              enabled: true,
              timezone: "UTC",
              storage: { mode: "separate", separateReports: true },
              phases: {
                light: { enabled: true, limit: 20, lookbackDays: 2 },
                rem: { enabled: true, limit: 10, lookbackDays: 2, minPatternStrength: 0 },
                deep: { minScore: 0, minRecallCount: 0, minUniqueQueries: 0 },
              },
            },
          },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  const complete = vi.fn(async (input: CompletionInput) => ({
    text: input.extraSystemPrompt?.includes("dream diary") ? "The archive glowed softly." : "",
  }));
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const registerHook = vi.fn();
  const api = createTestPluginApi({ config, logger, pluginConfig: {} });
  const runtimeMock = createPluginRuntimeMock();
  vi.mocked(runtimeMock.agent.resolveAgentTimeoutMs).mockReturnValue(180_000);
  registerShortTermPromotionDreaming({
    ...api,
    runtime: {
      ...api.runtime,
      agent: runtimeMock.agent,
      subagent: { ...runtimeMock.subagent, complete },
    },
    on: registerHook,
    registerService: vi.fn(),
  });
  const beforeReply = registerHook.mock.calls.find(([name]) => name === "before_agent_reply")?.[1];
  await beforeReply(
    { cleanedBody: MEMORY_DREAMING_SYSTEM_EVENT_TEXT },
    { trigger: "heartbeat", sessionKey: `agent:${trigger.agentId}:main`, ...trigger },
  );
  expect(logger.error).not.toHaveBeenCalled();
  return { modelAgentIds: new Set(complete.mock.calls.map(([input]) => input.agentId)) };
}

async function createFleet() {
  const main = await createWorkspaceWithNote("main");
  const mail = await createWorkspaceWithNote("mail");
  await seedSession("main", "Remember that the project review happens on Friday.");
  await seedSession("mail", "Remember that invoice 4711 from the inbox is overdue.");
  return { main, mail, mailBefore: await listFiles(mail) };
}

it("leaves a switched-off agent untouched and keeps sweeping the others", async () => {
  const { main, mail, mailBefore } = await createFleet();

  const result = await sweep(
    { main: { workspace: main }, mail: { workspace: mail, memory: off } },
    { agentId: "main", workspaceDir: main },
  );

  expect(await listFiles(mail)).toEqual(mailBefore);
  expect(result.modelAgentIds).toEqual(new Set(["main"]));
  expect(Object.keys(await listFiles(main))).toContain("DREAMS.md");
});

it("sweeps an explicitly enabled agent next to a switched-off one", async () => {
  const { main, mail, mailBefore } = await createFleet();

  const result = await sweep(
    { main: { workspace: main, memory: off }, mail: { workspace: mail, memory: on } },
    { agentId: "mail", workspaceDir: mail },
  );

  expect(Object.keys(await listFiles(mail))).toContain("DREAMS.md");
  expect(await listFiles(mail)).not.toEqual(mailBefore);
  expect(result.modelAgentIds).toEqual(new Set(["mail"]));
  expect(Object.keys(await listFiles(main))).toEqual([path.join("memory", `${DAY}.md`)]);
});

it("sweeps an agent without the setting by default", async () => {
  const { main, mail, mailBefore } = await createFleet();
  const plain = await createWorkspaceWithNote("plain");

  const result = await sweep(
    {
      main: { workspace: main },
      mail: { workspace: mail, memory: off },
      plain: { workspace: plain },
    },
    { agentId: "main", workspaceDir: main },
  );

  expect(await listFiles(mail)).toEqual(mailBefore);
  expect(Object.keys(await listFiles(plain))).toContain("DREAMS.md");
  expect(result.modelAgentIds).toEqual(new Set(["main", "plain"]));
});

it("sweeps a shared workspace for the remaining agent only", async () => {
  const { main: shared } = await createFleet();

  const result = await sweep(
    { main: { workspace: shared }, mail: { workspace: shared, memory: off } },
    { agentId: "mail", workspaceDir: shared },
  );

  const files = await listFiles(shared);
  const corpus = files[path.join("memory", ".dreams", "session-corpus", `${DAY}.txt`)];
  expect(corpus).toContain("project review");
  expect(corpus).not.toContain("invoice 4711");
  expect(result.modelAgentIds).toEqual(new Set(["main"]));
});

it("does not evaluate the existing memory of a switched-off agent", async () => {
  const mail = await createWorkspaceWithNote("mail");
  await recordShortTermRecalls({
    workspaceDir: mail,
    query: "overdue invoice",
    results: [
      {
        path: `memory/${DAY}.md`,
        source: "memory",
        startLine: 3,
        endLine: 3,
        score: 0.95,
        snippet: "Keep the mail backups in encrypted cold storage.",
      },
    ],
    nowMs: NOW_MS,
  });
  const filesBefore = await listFiles(mail);
  const storeBefore = await shortTermTestState.readRecallStore(
    mail,
    new Date(NOW_MS).toISOString(),
  );

  const result = await sweep(
    { mail: { workspace: mail, memory: off } },
    { agentId: "mail", workspaceDir: mail },
  );

  expect(await listFiles(mail)).toEqual(filesBefore);
  expect(await shortTermTestState.readRecallStore(mail, new Date(NOW_MS).toISOString())).toEqual(
    storeBefore,
  );
  expect(result.modelAgentIds).toEqual(new Set());
});
