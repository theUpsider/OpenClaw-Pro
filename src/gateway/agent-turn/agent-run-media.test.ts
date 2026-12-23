import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { observeParentSqlite } from "../../../test/helpers/sqlite-parent-observer.js";
import { createTestAdmittedRunContext } from "../../agents/admitted-run-context.test-support.js";
import { makeRunAgentAttemptParams } from "../../agents/command/attempt-execution.cli.test-support.js";
import { runAgentAttempt } from "../../agents/command/attempt-execution.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "../../agents/embedded-agent-runner/run/attempt-transcript-lifecycle.js";
import { buildSourceReplyPayloadState } from "../../agents/embedded-agent-runner/run/source-reply-payloads.js";
import {
  attemptResult,
  prepareAttempt,
} from "../../agents/embedded-agent-runner/run/terminal-preparation.test-support.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { transferCoreTtsToolResultProvenance } from "../../agents/tools/tts-tool-result-provenance.js";
import { createTtsTool } from "../../agents/tools/tts-tool.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { setRuntimeConfigSnapshot } from "../../config/io.js";
import {
  appendTranscriptMessageSync,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
  publishTranscriptUpdate,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AssistantMessage } from "../../llm/types.js";
import * as hookRunnerGlobal from "../../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { getRpcSourceIdentity } from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { attachSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import * as ttsRuntime from "../../tts/tts.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveManagedImageOriginalPath } from "../managed-image-attachments.custody.js";
import {
  cleanupManagedOutgoingMediaRecords,
  resolveManagedOutgoingMediaArtifactDownload,
} from "../managed-image-attachments.js";
import { listManagedImageRecordEntries } from "../managed-image-record-store.js";
import * as replyMedia from "../server-methods/chat-reply-media.js";
import * as transcriptMedia from "../server-methods/chat-transcript-persistence.js";
import { loadSessionEntryAsync } from "../session-entry-load.test-support.js";
import { createWorkerSessionPlacementStore } from "../worker-environments/placement-store.js";
import { createTrackedDispatch } from "./agent-run-dispatch.test-support.js";
import { dispatchAgentRunWithMedia } from "./agent-run-media.js";
import { testRpcSourceController } from "./rpc-source.test-support.js";

const mocks = vi.hoisted(() => ({
  command: vi.fn<typeof import("../../commands/agent.js").agentCommandFromGatewayIngress>(),
  embedded: vi.fn<typeof import("../../agents/embedded-agent.js").runEmbeddedAgent>(),
}));
// mock-isolation: Skip command admission while retaining real attempt forwarding below.
vi.mock("../../commands/agent.js", () => ({ agentCommandFromGatewayIngress: mocks.command }));
// mock-isolation: Replace model execution while preserving real dispatch and transcript custody.
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: mocks.embedded }));

afterEach(() => vi.restoreAllMocks());

async function writeMediaImage(state: OpenClawTestState, name: string) {
  const imagePath = path.join(state.workspaceDir, name);
  const png = createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 });
  await fs.mkdir(state.workspaceDir, { recursive: true });
  await fs.writeFile(imagePath, png);
  return { imagePath, png };
}

const assistantText = (text = "Completed") =>
  makeAgentAssistantMessage({ content: [{ type: "text", text }] });
const displayedImage = (fields: Record<string, unknown> = {}) =>
  expect.arrayContaining([expect.objectContaining({ type: "image", ...fields })]);
const managedImage = () =>
  expect.objectContaining({
    type: "image",
    url: expect.stringContaining("/api/chat/media/outgoing/"),
    artifactId: expect.any(String),
  });
const displayedText = (text: string) => expect.objectContaining({ type: "text", text });
const expectDisplay = (message: Record<string, unknown> | undefined, ...blocks: unknown[]) =>
  expect(message?.openclawDisplayContent).toEqual(expect.arrayContaining(blocks));
const withImage = (
  run: (
    state: OpenClawTestState,
    image: Awaited<ReturnType<typeof writeMediaImage>>,
  ) => Promise<void>,
) =>
  withOpenClawTestState({ label: "agent-run-media" }, async (state) =>
    run(state, await writeMediaImage(state, "image.png")),
  );

async function storedImage(sessionKey: string, png?: Buffer) {
  const records = await listManagedImageRecordEntries({ sessionKey });
  expect(records).toHaveLength(1);
  const record = records[0]?.record;
  assert(record);
  expect(record.messageId).toBe("progress");
  if (png) {
    expect(await fs.readFile(resolveManagedImageOriginalPath(record))).toEqual(png);
  }
  return record;
}

type MediaFinal = {
  payloads?: ReplyPayload[];
  committedMirror?: Record<string, unknown>;
  options?: Partial<AgentCommandGatewayIngressOpts>;
  incognito?: boolean;
  changeAfterPreparation?: "abort" | "permission" | "placement" | "route";
  abortAfterCommit?: boolean;
  retargetBeforeNormalization?: boolean;
  yielded?: true;
  finalizations?: number;
  followupRunId?: string;
};
const runFinalTurn = (state: OpenClawTestState, imagePath: string, final: MediaFinal) =>
  runMediaTurn(state, assistantText(), {
    payloads: [{ text: "Completed", mediaUrls: [imagePath] }],
    ...final,
  });
function expectSuccess({ result, context }: Awaited<ReturnType<typeof runMediaTurn>>) {
  expect(result.terminalOutcome.status).toBe("ok");
  expect(context.logGateway.warn).not.toHaveBeenCalled();
}

async function runMediaTurn(
  state: OpenClawTestState,
  authoredMessage: AssistantMessage,
  final: MediaFinal = {},
) {
  const { runId, sessionKey, entry, context } = createTrackedDispatch(final.followupRunId);
  const eventId = final.followupRunId ?? "progress";
  const sessionId = getRpcSourceIdentity(entry).sessionId;
  const controller = testRpcSourceController(entry);
  const logicalStore = final.retargetBeforeNormalization && state.statePath("media-session.json");
  const agents: NonNullable<OpenClawConfig["agents"]> = {
    entries: { main: { workspace: state.workspaceDir } },
  };
  const cfg: OpenClawConfig = {
    agents,
    plugins: { enabled: false },
  };
  if (logicalStore) {
    cfg.session = { store: logicalStore };
    agents.defaults = {
      sandbox: {
        mode: "off",
        workspaceAccess: "none",
        workspaceRoot: state.statePath("sandboxes"),
      },
    };
  }
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const scope = {
    agentId: "main",
    sessionId,
    sessionKey,
    storePath:
      logicalStore || (await loadSessionEntryAsync(sessionKey, { agentId: "main" })).storePath,
  };
  const transcriptScope = {
    ...scope,
    storePath: logicalStore ? state.statePath("media-session.main.sqlite") : scope.storePath,
  };
  const sessionEntry = { sessionId, lifecycleRevision: "initial", updatedAt: 1 };
  if (!final.followupRunId) {
    await replaceSessionEntry(transcriptScope, sessionEntry);
    // Admit the shared media store before entering the run-owned transcript context.
    expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);
  }
  const lifecycle = createEmbeddedAttemptTranscriptLifecycle({ runId, sessionId });
  let finalizationStatements = 0;
  const placements =
    final.changeAfterPreparation === "placement" ? createWorkerSessionPlacementStore() : undefined;
  if (final.retargetBeforeNormalization || final.changeAfterPreparation) {
    const prepare = replyMedia.prepareWebchatReplyMediaForDisplay;
    vi.spyOn(replyMedia, "prepareWebchatReplyMediaForDisplay").mockImplementationOnce(
      async (params) => {
        if (final.retargetBeforeNormalization) {
          await replaceSessionEntry(
            { ...scope, storePath: state.statePath("media-session.sqlite") },
            { ...sessionEntry, sandbox: "required" },
          );
        }
        const prepared = await prepare(params);
        if (final.changeAfterPreparation === "abort") {
          controller.abort();
        } else if (placements) {
          await placements.startDispatch({
            agentId: "main",
            sessionKey,
            sessionId,
            executionMode: "worker-turn",
          });
        } else if (final.changeAfterPreparation) {
          await patchSessionEntryCore(scope, () =>
            final.changeAfterPreparation === "permission"
              ? { permissionMode: "workspace" }
              : {
                  delivery: normalizeSessionDeliveryState({
                    context: { channel: "telegram", to: "new-peer" },
                  }),
                  totalTokens: 42,
                },
          );
        }
        return prepared;
      },
    );
  }
  if (final.abortAfterCommit) {
    const enrich = transcriptMedia.enrichAssistantTranscriptMediaForRun;
    vi.spyOn(transcriptMedia, "enrichAssistantTranscriptMediaForRun").mockImplementationOnce(
      async (params) => {
        const rewritten = await enrich(params);
        controller.abort();
        return rewritten;
      },
    );
  }
  mocks.command.mockImplementationOnce(async (options) => {
    const attempt = makeRunAgentAttemptParams({
      agentDir: state.agentDir(),
      workspaceDir: state.workspaceDir,
      cfg,
      sessionEntry,
      sessionKey,
      sessionTarget: scope,
      storePath: scope.storePath,
      runId,
      agentHarnessRuntimeOverride: "openclaw",
      pluginsEnabled: false,
      opts: options,
    });
    const result = await runAgentAttempt(attempt);
    const statements = observeParentSqlite();
    try {
      for (let count = 0; count < (final.finalizations ?? 1); count += 1) {
        await options.beforeTerminalDelivery?.({
          payloads: final.payloads ?? [],
          sessionId,
          lifecycleRevision: sessionEntry.lifecycleRevision,
          storePath: scope.storePath,
          ...(final.yielded ? { yielded: true } : {}),
        });
      }
    } finally {
      finalizationStatements += Object.values(statements.counts).reduce((sum, n) => sum + n, 0);
      statements.restore();
    }
    return { payloads: [], meta: result.meta };
  });
  mocks.embedded.mockImplementationOnce(async (options) => {
    try {
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          assertCommitAllowed: () => entry.input.abortSignal.throwIfAborted(),
          withTranscriptWrite: (operation) => lifecycle.withTranscriptWrite(operation),
        },
        async () => {
          if (final.committedMirror) {
            expect(
              appendTranscriptMessageSync(scope, {
                eventId: "delivery-mirror",
                message: final.committedMirror,
              }),
            ).toMatchObject({ ok: true });
          }
          const message = runAgentHarnessBeforeMessageWriteHook({
            message: attachSessionTranscriptRunId(authoredMessage, runId),
            prepareAssistantTranscriptMessage: options.prepareAssistantTranscriptMessage,
          });
          assert(message, "Expected a commentary message");
          const appended = appendTranscriptMessageSync(scope, { eventId, message });
          expect(appended).toMatchObject({ ok: true });
          await publishTranscriptUpdate(scope, { message, messageId: eventId, runId });
        },
      );
    } finally {
      await lifecycle.dispose();
    }
    return { payloads: [], meta: { durationMs: 0, terminalReply: { disposition: "empty" } } };
  });
  const readAssistantRows = () =>
    loadTranscriptEventsSync(transcriptScope).flatMap((event) => {
      const row = asOptionalRecord(event);
      const message = asOptionalRecord(row?.message);
      return row?.type === "message" && message?.role === "assistant"
        ? [{ id: row.id, message }]
        : [];
    });
  const readMessage = () => readAssistantRows().find(({ id }) => id === eventId)?.message;
  let messageAtFinal: Record<string, unknown> | undefined;
  const result = await dispatchAgentRunWithMedia(
    {
      admittedRunEntry: entry,
      ingressOpts: {
        message: "Show progress",
        sessionKey,
        sessionId,
        abortSignal: entry.input.abortSignal,
        allowModelOverride: false,
        channel: "webchat",
        ...final.options,
      },
      runId,
      dedupeKeys: [],
      abortController: controller,
      cleanupAbortController: () => {
        rpcSourceTesting.deleteExpected(runId, entry);
      },
      io: {
        emitAcceptance: vi.fn(),
        emitFinal: () => {
          messageAtFinal = readMessage();
        },
      },
      context,
      isIncognito: final.incognito,
    },
    {
      cfg,
      client: null,
      activeSessionAgentId: "main",
      prepared: {
        lifecycleStorePath: scope.storePath,
        replyDispatchRuntime: {
          agentId: "main",
          agentDir: state.agentDir(),
          workspaceDir: state.workspaceDir,
          config: cfg,
          modelCatalog: { entries: [], routeVariants: [] },
          inboundPluginRegistry: createEmptyPluginRegistry(),
          pluginGeneration: {
            remoteCatalog: null,
            pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
            inlineProviderModels: [],
            configuredCatalogEntries: [],
          },
        },
      },
    },
  );
  return {
    result,
    context,
    sessionKey,
    message: readMessage(),
    assistantRows: readAssistantRows(),
    messageAtFinal,
    finalizationStatements,
    retargetedEntry: logicalStore
      ? (await loadSessionEntryAsync(sessionKey, { agentId: "main" })).entry
      : undefined,
  };
}

it("preserves agent-run commentary attachments after their source files are removed", () =>
  withImage(async (state, { imagePath, png }) => {
    const { imagePath: hookImagePath } = await writeMediaImage(state, "hook-added.png");
    vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
      createHookRunnerWithRegistry([
        {
          hookName: "before_message_write",
          handler: (event: unknown) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            const first = Array.isArray(message?.content)
              ? asOptionalRecord(message.content[0])
              : undefined;
            if (first?.type === "text" && typeof first.text === "string") {
              first.text += `\nMEDIA:${hookImagePath}`;
            }
          },
        },
      ]).runner,
    );
    const turn = await runMediaTurn(
      state,
      makeAgentAssistantMessage({
        content: [
          {
            type: "text",
            text: `Before\nMEDIA:${imagePath}`,
            textSignature: JSON.stringify({ v: 1, id: "progress", phase: "commentary" }),
          },
          { type: "toolCall", id: "next", name: "read", arguments: { path: "next.ts" } },
        ],
        stopReason: "toolUse",
      }),
    );
    const { sessionKey, message } = turn;
    expectSuccess(turn);
    expect(message).toMatchObject({
      stopReason: "toolUse",
      openclawDelivery: { mediaUrls: [imagePath] },
      openclawDisplayContent: expect.arrayContaining([
        managedImage(),
        displayedText(`MEDIA:${hookImagePath}`),
      ]),
    });
    assert(Array.isArray(message?.openclawDisplayContent));
    const image = message.openclawDisplayContent
      .map(asOptionalRecord)
      .find((b) => b?.type === "image");
    assert(typeof image?.artifactId === "string", "Expected a managed commentary artifact");
    await Promise.all([imagePath, hookImagePath].map((file) => fs.unlink(file)));
    await expect(
      resolveManagedOutgoingMediaArtifactDownload({
        sessionKey,
        agentId: "main",
        artifactId: image.artifactId,
      }),
    ).resolves.toMatchObject({
      artifactId: image.artifactId,
      mimeType: "image/png",
      sizeBytes: png.length,
    });
    await storedImage(sessionKey, png);
  }));

it.each(["structured attachment", "store alias"] as const)(
  "owns the agent-run final %s before publishing completion",
  (source) =>
    withImage(async (state, { imagePath }) => {
      const text =
        source === "structured attachment" ? "Completed" : `Completed\nMEDIA:${imagePath}`;
      const authored = assistantText(text);
      const payload: ReplyPayload = { text };
      if (source === "structured attachment") {
        payload.mediaUrls = [imagePath];
        payload.attachments = [{ path: imagePath, mimeType: "image/png" }];
      }
      const turn = await runMediaTurn(state, authored, {
        payloads: [payload],
        retargetBeforeNormalization: source === "store alias",
      });
      const { sessionKey, message, messageAtFinal, finalizationStatements } = turn;
      expectSuccess(turn);
      expect(message?.content).toEqual(authored.content);
      if (source === "store alias") {
        expect(turn.retargetedEntry?.sandbox).toBe("required");
        expect(messageAtFinal?.openclawDisplayContent).toEqual(
          displayedImage({ artifactId: expect.any(String) }),
        );
        return;
      }
      expect(finalizationStatements).toBe(0);
      expectDisplay(messageAtFinal, displayedText("Completed"), managedImage());
      await storedImage(sessionKey);
    }),
);

it.each([true, false])(
  "enriches message-tool source media only without a committed owner (committed: %s)",
  (committed) =>
    withImage(async (state, { imagePath }) => {
      const text = "File ready";
      const idempotencyKey = "message-tool-source-reply";
      const { replyItems } = buildSourceReplyPayloadState({
        sessionKey: "agent:main:dispatch-owner",
        agentId: "main",
        payloads: [
          {
            text,
            mediaUrls: [imagePath],
            attachments: [{ path: imagePath, mimeType: "image/png" }],
            idempotencyKey,
            transcriptOwner: true,
          },
        ],
      });
      const turn = await runMediaTurn(state, assistantText(""), {
        payloads: replyItems,
        options: { sourceReplyDeliveryMode: "message_tool_only" },
        committedMirror: committed
          ? {
              role: "assistant",
              provider: "openclaw",
              model: "delivery-mirror",
              idempotencyKey,
              content: [{ type: "text", text }],
              openclawDisplayContent: [{ type: "text", text }],
            }
          : undefined,
      });
      expectSuccess(turn);
      if (committed) {
        expect(turn.message?.openclawDisplayContent).toBeUndefined();
        expect(await listManagedImageRecordEntries({ sessionKey: turn.sessionKey })).toEqual([]);
      } else {
        expectDisplay(turn.messageAtFinal, displayedText(text), managedImage());
        await storedImage(turn.sessionKey);
      }
    }),
);

type YieldMediaSource = "tool result" | "inspected image" | "authored directive" | "speech";

async function prepareYield(state: OpenClawTestState, source: YieldMediaSource, imagePath: string) {
  const text = source === "authored directive" ? `Waiting\nMEDIA:${imagePath}` : "";
  const yielded = makeAgentAssistantMessage({
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      { type: "toolCall", id: "yield-call", name: "sessions_yield", arguments: {} },
    ],
    stopReason: "toolUse",
  });
  const admittedRunContext = createTestAdmittedRunContext("dispatch-run");
  const mediaPath = source === "speech" ? path.join(state.workspaceDir, "speech.wav") : imagePath;
  const attempt = attemptResult(
    {
      terminal: { kind: "aborted", source: "yield_cleanup" },
      yieldDetected: true,
      assistantTexts: text ? [text] : [],
      ...(text ? {} : { toolMediaUrls: [mediaPath] }),
      ...(source === "inspected image" ? { inspectedImageUrls: [mediaPath] } : {}),
      ...(source === "speech" ? { toolAudioAsVoice: true, toolTrustedLocalMedia: true } : {}),
    },
    yielded,
  );
  if (source === "speech") {
    const samples = Buffer.alloc(1_600);
    const header = Buffer.from(
      "524946466406000057415645666d74201000000001000100401f0000803e00000200100064617461",
      "hex",
    );
    const size = Buffer.alloc(4);
    size.writeUInt32LE(samples.length);
    await fs.writeFile(mediaPath, Buffer.concat([header, size, samples]));
    vi.spyOn(ttsRuntime, "textToSpeech").mockResolvedValueOnce({
      success: true,
      audioPath: mediaPath,
      provider: "test",
      audioAsVoice: true,
    });
    transferCoreTtsToolResultProvenance(
      await createTtsTool({ config: {} }).execute("speech-call", { text: "Still working" }),
      attempt,
      [mediaPath],
      admittedRunContext.operationalRunInstance,
    );
  }
  const prepared = await prepareAttempt({
    attempt,
    admittedRunContext,
    currentAttemptCompletedAssistant: yielded,
  });
  const payloads = prepared.payloadsWithToolMedia ?? [];
  expect(payloads.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([mediaPath]);
  return { yielded, payloads };
}

async function expectYieldedMedia(
  { assistantRows, sessionKey }: Awaited<ReturnType<typeof runMediaTurn>>,
  type: "image" | "audio" = "image",
) {
  const rows = assistantRows.filter(
    ({ message }) => message.idempotencyKey === "dispatch-run:assistant-media",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.message.openclawDisplayContent).toEqual([
    expect.objectContaining({
      type,
      url: expect.stringContaining("/api/chat/media/outgoing/"),
      artifactId: expect.any(String),
    }),
  ]);
  const readRecords = async () =>
    (await listManagedImageRecordEntries({ sessionKey })).map(({ record }) => record);
  const records = await readRecords();
  expect(records).toEqual([expect.objectContaining({ messageId: rows[0]?.id })]);
  await cleanupManagedOutgoingMediaRecords({ nowMs: Date.now() + 24 * 60 * 60 * 1_000 });
  expect(await readRecords()).toEqual(records);
}

it.each(["tool result", "inspected image", "authored directive", "speech"] as const)(
  "keeps %s media from a clean yield",
  (source) =>
    withImage(async (state, { imagePath }) => {
      const { yielded, payloads } = await prepareYield(state, source, imagePath);
      const turn = await runMediaTurn(state, yielded, { payloads, yielded: true });
      expectSuccess(turn);
      expect(turn.finalizationStatements).toBe(0);
      expect(turn.message?.content).toEqual(yielded.content);
      expect(turn.assistantRows).toHaveLength(2);
      await expectYieldedMedia(turn, source === "speech" ? "audio" : "image");
    }),
);

it("commits yielded media once across repeated finalization and a follow-up run", () =>
  withImage(async (state, { imagePath }) => {
    const { yielded, payloads } = await prepareYield(state, "tool result", imagePath);
    const turn = await runMediaTurn(state, yielded, { payloads, yielded: true, finalizations: 2 });
    expectSuccess(turn);
    expect(turn.assistantRows).toHaveLength(2);
    await expectYieldedMedia(turn);

    const followup = await runMediaTurn(state, assistantText("All done"), {
      payloads: [{ text: "All done" }],
      followupRunId: "followup-run",
    });
    expectSuccess(followup);
    expect(followup.message?.openclawDisplayContent).toBeUndefined();
    expect(followup.assistantRows).toHaveLength(3);
    await expectYieldedMedia(followup);
  }));

it("enriches the terminal reply of a yielded run instead of appending another row", () =>
  withImage(async (state, { imagePath }) => {
    const turn = await runFinalTurn(state, imagePath, { yielded: true });
    expectSuccess(turn);
    expect(turn.assistantRows).toHaveLength(1);
    expectDisplay(turn.messageAtFinal, displayedText("Completed"), managedImage());
    await storedImage(turn.sessionKey);
  }));

it("fails a run without a yield or terminal reply to own its media", () =>
  withImage(async (state, { imagePath }) => {
    const { yielded, payloads } = await prepareYield(state, "tool result", imagePath);
    const { result, assistantRows, sessionKey } = await runMediaTurn(state, yielded, { payloads });
    expect(result.terminalOutcome).toMatchObject({
      status: "error",
      error: expect.stringContaining("no owning assistant transcript message"),
    });
    expect(assistantRows).toHaveLength(1);
    expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);
  }));

it.each(["abort", "permission", "placement"] as const)(
  "does not append yielded media after a %s change",
  (change) =>
    withImage(async (state, { imagePath }) => {
      const { yielded, payloads } = await prepareYield(state, "tool result", imagePath);
      const { result, assistantRows, sessionKey } = await runMediaTurn(state, yielded, {
        payloads,
        yielded: true,
        changeAfterPreparation: change,
      });
      expect(result.terminalOutcome.status).toBe("error");
      if (change === "abort") {
        expect(result.terminalOutcome).toMatchObject({ reason: "cancelled", stopReason: "rpc" });
      }
      expect(assistantRows).toHaveLength(1);
      expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);
    }),
);

it.each<MediaFinal & { name: string; payload?: Partial<ReplyPayload> }>([
  { name: "sensitive media", payload: { sensitiveMedia: true } },
  { name: "reasoning media", payload: { isReasoning: true } },
  { name: "tool-only source reply", options: { sourceReplyDeliveryMode: "message_tool_only" } },
  { name: "private completion", options: { privateCompletion: true } },
  { name: "internal session effects", options: { sessionEffects: "internal" } },
  { name: "external delivery", options: { deliver: true, channel: "telegram" } },
  { name: "incognito dispatch", incognito: true },
])("does not retain final $name through the WebChat projector", (scenario) =>
  withImage(async (state, { imagePath }) => {
    const { sessionKey, message } = await runFinalTurn(state, imagePath, {
      payloads: [{ text: "Completed", mediaUrls: [imagePath], ...scenario.payload }],
      options: scenario.options,
      incognito: scenario.incognito,
    });
    expect(message?.openclawDisplayContent).toBeUndefined();
    expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);
  }),
);

it.each(["abort", "permission", "placement", "route"] as const)(
  "settles prepared final media after a %s change",
  (change) =>
    withImage(async (state, { imagePath }) => {
      const { result, sessionKey, message, messageAtFinal } = await runFinalTurn(state, imagePath, {
        changeAfterPreparation: change,
      });
      expect(result.terminalOutcome.status).toBe(change === "route" ? "ok" : "error");
      if (change === "abort") {
        expect(result.terminalOutcome).toMatchObject({ reason: "cancelled", stopReason: "rpc" });
      }
      if (change === "route") {
        expect(messageAtFinal?.openclawDisplayContent).toEqual(displayedImage());
        await storedImage(sessionKey);
      } else {
        expect(message?.openclawDisplayContent).toBeUndefined();
        expect(messageAtFinal?.openclawDisplayContent).toBeUndefined();
        expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);
      }
    }),
);

it("settles committed media ownership even when the run aborts before publication", () =>
  withImage(async (state, { imagePath, png }) => {
    const { sessionKey, messageAtFinal } = await runFinalTurn(state, imagePath, {
      abortAfterCommit: true,
    });
    expect(messageAtFinal?.openclawDisplayContent).toEqual(displayedImage());
    await storedImage(sessionKey, png);
  }));

it("publishes a Markdown file-link ZIP as a managed download and retains the authored transcript", () =>
  withOpenClawTestState({ label: "agent-file-link" }, async (state) => {
    const zipPath = path.join(state.workspaceDir, "report.zip");
    const zip = Buffer.from("504b0506000000000000000000000000000000000000", "hex");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(zipPath, zip);
    const text = `[Download ZIP](${pathToFileURL(zipPath).href})`;
    const authored = assistantText(text);
    const turn = await runMediaTurn(state, authored, { payloads: [{ text }] });
    expectSuccess(turn);
    expect(turn.message?.content).toEqual(authored.content);
    const records = await listManagedImageRecordEntries({ sessionKey: turn.sessionKey });
    expect(records).toHaveLength(1);
    const record = records[0]?.record;
    assert(record);
    expect(await fs.readFile(resolveManagedImageOriginalPath(record))).toEqual(zip);
    await fs.unlink(zipPath);
    assert(Array.isArray(turn.messageAtFinal?.openclawDisplayContent));
    const block = turn.messageAtFinal.openclawDisplayContent
      .map(asOptionalRecord)
      .find((item) => item?.type === "attachment");
    const attachment = asOptionalRecord(block?.attachment);
    assert(typeof attachment?.artifactId === "string");
    await expect(
      resolveManagedOutgoingMediaArtifactDownload({
        sessionKey: turn.sessionKey,
        agentId: "main",
        artifactId: attachment.artifactId,
      }),
    ).resolves.toMatchObject({ mimeType: "application/zip", sizeBytes: zip.length });
    expect(JSON.stringify(turn.messageAtFinal?.openclawDisplayContent)).toContain(
      "/api/chat/media/outgoing/",
    );
    expect(JSON.stringify(turn.messageAtFinal?.openclawDisplayContent)).not.toContain("file://");
  }));
