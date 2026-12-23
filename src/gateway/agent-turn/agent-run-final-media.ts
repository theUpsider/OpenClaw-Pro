import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { getRuntimeConfig } from "../../config/io.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import {
  readTranscriptEventId,
  readTranscriptEventMessage,
} from "../../config/sessions/session-accessor.sqlite-read.js";
import { findTranscriptEvent } from "../../config/sessions/session-transcript-match.js";
import {
  SessionTranscriptWriterClaimReboundError,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import { toErrorObject } from "../../infra/errors.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import {
  attachManagedOutgoingMediaToMessage,
  removeManagedOutgoingMediaBlocks,
} from "../managed-image-attachments.js";
import {
  hasAssistantDisplayMediaContent,
  type AssistantDisplayContentBlock,
} from "../server-methods/chat-assistant-content.js";
import {
  captureWebchatReplyMediaAuthority,
  prepareWebchatReplyMediaForDisplay,
} from "../server-methods/chat-reply-media.js";
import type { createAssistantCommentaryMediaCustody } from "../server-methods/chat-send-commentary-media.js";
import { appendInjectedAssistantMessageToTranscript } from "../server-methods/chat-transcript-inject.js";
import {
  enrichAssistantTranscriptMediaForRun,
  hideOwnedAssistantMediaDirectives,
  publishAssistantTranscriptRewrite,
} from "../server-methods/chat-transcript-persistence.js";
import { readCommittedSourceReplyContent } from "../server-methods/chat-transcript-source-reply-owner.js";
import { withGatewaySessionEntry } from "../session-utils-store.js";
import {
  capturePlacementReplicaRead,
  prepareSessionPlacementRead,
} from "../worker-environments/placement-turn-authority.js";

async function linkFinalMedia(
  messageId: string,
  blocks: readonly AssistantDisplayContentBlock[],
): Promise<void> {
  if (
    !blocks.some(
      (block) =>
        block.type === "image" ||
        block.type === "audio" ||
        block.type === "video" ||
        block.type === "attachment",
    )
  ) {
    return;
  }
  const attach = () => attachManagedOutgoingMediaToMessage({ messageId, blocks });
  if (!(await attach().catch(() => false)) && !(await attach())) {
    throw new Error("WebChat final media ownership could not be persisted");
  }
}

/** Materialize one visible agent final before its Gateway run releases custody. */
export async function finalizeAgentRunMedia(
  params: Parameters<typeof createAssistantCommentaryMediaCustody>[0] & {
    options: AgentCommandGatewayIngressOpts;
  },
  reply: NonNullable<
    Parameters<NonNullable<AgentCommandGatewayIngressOpts["beforeTerminalDelivery"]>>[0]
  >,
  candidates: OutboundPayloadPlan[],
): Promise<void> {
  const { options, session } = params;
  const visible = new Set(
    selectSourceDeliverablePayloads(
      candidates.map((entry) => entry.payload),
      options,
    ),
  );
  const plan = candidates.filter((entry) => visible.has(entry.payload));
  if (!plan.some(({ parts }) => parts.mediaUrls.length > 0)) {
    return;
  }
  const runId = params.getRunId();
  const assertCurrent = () => {
    params.abortSignal?.throwIfAborted();
    if (!params.isCurrent() || params.getRunId() !== runId) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
  };
  assertCurrent();
  let active = true;
  let predicate: ReturnType<typeof retainPreparedSessionEntryPredicate> | undefined;
  let releaseSource: (() => void) | undefined;
  let releasePlacement: (() => void) | undefined;
  let work: Promise<void> | undefined;
  const release = () => {
    active = false;
    predicate?.release();
    releaseSource?.();
    releasePlacement?.();
  };
  try {
    const state = captureOpenClawStateWorkerContext();
    const placement = await prepareSessionPlacementRead(
      state.admission.databasePath,
      reply.sessionId,
      async () => {
        const publish = capturePlacementReplicaRead(state.admission.identity);
        const records = await executeOpenClawStateWorker(state, {
          type: "workerPlacements.read",
          input: { sessionIds: [reply.sessionId] },
        });
        publish(records, [reply.sessionId]);
        return records[0];
      },
    );
    releasePlacement = placement.release;
    assertCurrent();
    const initialPlacement = placement.current();
    const prepared = await withGatewaySessionEntry(
      session.sessionKey,
      { agentId: session.agentId },
      (selected) => {
        assertCurrent();
        const source = selected.capturedReadSource;
        if (
          selected.storePath !== reply.storePath ||
          selected.entry?.sessionId !== reply.sessionId ||
          selected.entry.lifecycleRevision !== reply.lifecycleRevision ||
          !source ||
          typeof source.databaseIdentity !== "string"
        ) {
          throw new SessionTranscriptWriterClaimReboundError();
        }
        const databaseIdentity = `file:${source.databaseIdentity}`;
        const scope = {
          ...session,
          sessionEntry: selected.entry,
          requesterContext: params.requesterContext,
          accountId: params.accountId,
        };
        const authority = captureWebchatReplyMediaAuthority(scope, initialPlacement);
        predicate = retainPreparedSessionEntryPredicate({
          databaseIdentity,
          sessionKey: selected.legacyKey ?? selected.canonicalKey,
          entry: selected.entry,
          matches: (_before, after) => authority.matches(after, initialPlacement),
        });
        releaseSource = registerOpenClawAgentDatabaseAsyncResource({
          agentId: source.agentId,
          path: source.path,
          revoke: () => {
            active = false;
          },
          close: async () => {
            active = false;
            await Promise.allSettled(work ? [work] : []);
          },
        });
        return {
          ...scope,
          readSource: source,
          workspace: authority.workspace,
          prepareRead: predicate.prepareRead,
          release,
          assertCurrent: () => {
            assertCurrent();
            assertExistingDatabaseIdentity(source.path, databaseIdentity, source.databaseBirthtime);
            if (
              !active ||
              !predicate?.isCurrent() ||
              !authority.matches(scope.sessionEntry, placement.current(), getRuntimeConfig())
            ) {
              throw new SessionTranscriptWriterClaimReboundError();
            }
          },
        };
      },
      session.cfg,
    );
    work = (async () => {
      const scope = {
        sessionKey: session.sessionKey,
        agentId: session.agentId,
        sessionId: reply.sessionId,
        storePath: reply.storePath,
      };
      const committedSourceContent = await Promise.all(
        plan.map(({ payload }) =>
          readCommittedSourceReplyContent({
            scope,
            payload,
            abortSignal: params.abortSignal,
            assertCurrent: prepared.assertCurrent,
          }),
        ),
      );
      prepared.assertCurrent();
      const uncommitted = plan.filter((_, index) => !committedSourceContent[index]);
      if (!uncommitted.some(({ parts }) => parts.mediaUrls.length > 0)) {
        return;
      }
      const mediaUrls = uncommitted.flatMap((entry) => entry.parts.mediaUrls);
      const yieldedMediaKey = `${runId}:assistant-media`;
      const hideDirectives = async (ownedMediaUrls: readonly string[]) => {
        const rewritten = await withSessionTranscriptWriteAssertion(
          scope,
          prepared.assertCurrent,
          () =>
            hideOwnedAssistantMediaDirectives({
              scope,
              readSource: prepared.readSource,
              runId,
              expectedLifecycleRevision: reply.lifecycleRevision ?? null,
              mediaUrls: ownedMediaUrls,
            }),
        );
        await publishAssistantTranscriptRewrite({
          scope,
          readSource: prepared.readSource,
          rewritten,
        });
      };
      if (reply.yielded) {
        const committed = await findTranscriptEvent(
          { ...scope, storePath: prepared.readSource.path },
          { kind: "idempotency", key: yieldedMediaKey },
          params.abortSignal,
        );
        prepared.assertCurrent();
        const messageId = committed && readTranscriptEventId(committed.event);
        if (messageId) {
          const message = readTranscriptEventMessage(committed.event);
          await linkFinalMedia(messageId, readAssistantDisplayContent(message));
          const delivery = asOptionalRecord(asOptionalRecord(message)?.openclawDelivery);
          const committedMedia = new Set(
            filterStringEntries(delivery?.mediaUrls).map(normalizeMediaReferenceForComparison),
          );
          const owned = mediaUrls.filter((url) =>
            committedMedia.has(normalizeMediaReferenceForComparison(url)),
          );
          if (owned.length < mediaUrls.length) {
            params.logGateway.warn("webchat yielded media retry omitted new attachments", {
              runId,
              messageId,
              committedMediaCount: committedMedia.size,
              omittedMediaCount: mediaUrls.length - owned.length,
            });
          }
          await hideDirectives(owned);
          return;
        }
      }
      const { persistedAssistantContent: content, mediaBySource } =
        await prepareWebchatReplyMediaForDisplay({
          scope: prepared,
          storePath: scope.storePath,
          inputs: uncommitted.map((entry) => ({ kind: "prepared", plan: entry })),
          abortSignal: params.abortSignal,
          includeSensitiveMedia: false,
          includeSensitiveDisplay: false,
        });
      if (!content || !hasAssistantDisplayMediaContent(content)) {
        throw new Error("WebChat final media could not be prepared");
      }
      let retained = false;
      try {
        const rewritten = await withSessionTranscriptWriteAssertion(
          scope,
          prepared.assertCurrent,
          () =>
            enrichAssistantTranscriptMediaForRun({
              scope,
              readSource: prepared.readSource,
              runId,
              expectedLifecycleRevision: reply.lifecycleRevision ?? null,
              content,
              mediaBySource,
              mediaUrls,
            }),
        );
        if (!rewritten && reply.yielded) {
          const appended = await appendInjectedAssistantMessageToTranscript({
            ...scope,
            readSource: prepared.readSource,
            expectedSessionId: scope.sessionId,
            expectedLifecycleRevision: reply.lifecycleRevision ?? null,
            message: "",
            content: content.filter((block) => block.type !== "text"),
            managedMediaUrls: mediaUrls,
            idempotencyKey: yieldedMediaKey,
            assertCurrent: prepared.assertCurrent,
            config: session.cfg,
            onMessageCommitted: (receipt, acceptCompletion) => {
              retained = true;
              acceptCompletion(() =>
                linkFinalMedia(receipt.messageId, readAssistantDisplayContent(receipt.message)),
              );
            },
          });
          if (!appended.ok) {
            throw toErrorObject(
              appended.cause,
              `WebChat yielded media append failed: ${appended.error}`,
            );
          }
          await hideDirectives(mediaUrls);
          return;
        }
        if (!rewritten) {
          throw new Error("WebChat final media has no owning assistant transcript message");
        }
        // Committed transcript references own their artifacts even if this run is then revoked.
        retained = true;
        await linkFinalMedia(rewritten.messageId, content);
        await publishAssistantTranscriptRewrite({
          scope,
          readSource: prepared.readSource,
          rewritten: [rewritten],
        });
      } catch (error) {
        retained ||= hasSqliteWorkerOutcomeUnknown(error);
        throw error;
      } finally {
        if (!retained) {
          await removeManagedOutgoingMediaBlocks({ blocks: content, messageId: null });
        }
      }
    })();
    await work;
  } finally {
    release();
  }
}
