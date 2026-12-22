import { normalizeOptionalString as relationKey } from "@openclaw/normalization-core/string-coerce";
import type { BoundAgentRunSessionTarget } from "../../agents/run-session-target.types.js";
import { resolvePreparedSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import {
  isToolAllowed,
  resolveSandboxToolPolicyForAgent,
} from "../../agents/sandbox/tool-policy.js";
import type { AgentToolGatewayRequestCaller } from "../../agents/tools/in-process-gateway.js";
import {
  createAgentToAgentPolicy,
  formatSessionToolAccessDenial,
  resolveEffectiveSessionToolsVisibility,
  resolveSandboxedSessionToolContext,
  resolveSendAuthorizationTargetSessionKey,
  resolveSessionToolAccess,
} from "../../agents/tools/sessions-access.js";
import { getRuntimeConfig } from "../../config/config.js";
import { createRuntimeConfigReader } from "../../config/runtime-snapshot.js";
import type { SessionEntry } from "../../config/sessions.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import {
  classifySessionKeyShape,
  isUnscopedSessionKeySentinel,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../session-utils-store-worker.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import type { WorkerSessionPlacementStore } from "./placement-store.js";
import { getWorkerTurnExecutionIdentityCapability } from "./placement-turn-claim-events.js";

export type WorkerSessionToolSource = {
  agentId: string;
  sessionKey: string;
  sessionId: string;
  turnClaim: NonNullable<WorkerConnectionIdentity["turnClaim"]> & {
    owner: { kind: "worker"; environmentId: string; ownerEpoch: number };
  };
  entry: SessionEntry;
};

type WorkerSessionToolIdentity = Pick<
  BoundAgentRunSessionTarget,
  "agentId" | "sessionKey" | "sessionId" | "storePath"
>;

export type WorkerSessionToolTarget = WorkerSessionToolIdentity & {
  topologyParent?: WorkerSessionToolIdentity;
  /**
   * `tree`: exact live parent, child, or sibling incarnation.
   * `policy`: any other exact live session the Gateway session-tool rules let
   * the source send to (visibility, agent-to-agent, send-only, sandbox).
   */
  authority: "tree" | "policy";
};

export async function readWorkerSessionToolEntry(sessionKey: string, agentId?: string) {
  const target = await resolveGatewaySessionStoreTargetInWorker({
    cfg: getRuntimeConfig(),
    key: sessionKey,
    agentId,
  });
  return {
    ...target,
    storePath: target.readSource?.path ?? target.storePath,
    entry: target.store[target.canonicalKey],
  };
}

export async function resolveWorkerSessionToolSource(params: {
  identity: WorkerConnectionIdentity;
  placements: WorkerSessionPlacementStore;
}): Promise<WorkerSessionToolSource> {
  const identity = params.identity;
  const claim = identity.turnClaim;
  if (!identity.sessionId || !claim || claim.owner.kind !== "worker") {
    throw new Error("Worker session operation requires an active source turn");
  }
  const authority = await params.placements.prepareTurnClaimAuthority(claim);
  try {
    const source = authority.identity;
    const assertCurrent = () => {
      if (!authority.isCurrent()) {
        throw new Error("Worker source session placement changed");
      }
    };
    const bound = getWorkerTurnExecutionIdentityCapability(params.placements, claim)?.sessionTarget;
    const loaded = bound
      ? {
          canonicalKey: bound.sessionKey,
          entry: await withSessionEntryReadOnlyInWorker(bound, assertCurrent, async (read) => {
            if (!read.ok) {
              throw read.error;
            }
            return read.value;
          }),
        }
      : await readWorkerSessionToolEntry(source.sessionKey, source.agentId);
    assertCurrent();
    if (
      loaded.canonicalKey !== source.sessionKey ||
      loaded.entry?.sessionId !== identity.sessionId ||
      loaded.entry.archivedAt !== undefined
    ) {
      throw new Error("Worker source session incarnation changed");
    }
    return {
      agentId: source.agentId,
      sessionKey: source.sessionKey,
      sessionId: identity.sessionId,
      turnClaim: { ...claim, owner: claim.owner },
      entry: loaded.entry,
    };
  } finally {
    authority.release();
  }
}

/** A session-tool rule denied a non-family send; reported as `forbidden`. */
export class WorkerSessionSendDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerSessionSendDeniedError";
  }
}

/**
 * Decide a non-family target with the same session-tool access rules a Gateway
 * session of the same agent uses. Reads the current runtime config on every
 * call, so a revoked rule denies the next check before the message effect.
 */
async function assertWorkerSessionSendPolicy(params: {
  source: WorkerSessionToolSource;
  targetAgentId: string;
  targetSessionKey: string;
  sourceSandboxed?: boolean;
  sourceSandboxSendAllowed?: boolean;
  sourceSandboxAgentId?: string;
  callGateway?: AgentToolGatewayRequestCaller;
}): Promise<void> {
  const cfg = getRuntimeConfig();
  const storedSandboxed = resolvePreparedSandboxRuntimeStatus({
    cfg,
    agentId: params.source.agentId,
    sessionKey: params.source.sessionKey,
    preparedSessionEntry: params.source.entry,
  }).sandboxed;
  // A Gateway run decides with its own sandbox classification in the tool
  // preflight and with that classification or the stored row's in admission.
  // The launched turn's classification is bound to the claim; when it is
  // unknown, both outcomes must allow, since a sandbox clamp is not monotone.
  const classifications =
    params.sourceSandboxed === undefined
      ? [false, true]
      : [...new Set([params.sourceSandboxed, params.sourceSandboxed || storedSandboxed])];
  const targetKey = params.targetSessionKey.trim();
  for (const sandboxed of classifications) {
    // A sandboxed Gateway run is offered sessions_send only under its sandbox
    // tool policy as launched; a later reload can narrow but never widen it.
    // The tool policy follows the run's own classification; the stored row
    // only adds the admission's visibility clamp.
    const runSandboxed = params.sourceSandboxed ?? sandboxed;
    if (
      runSandboxed &&
      (params.sourceSandboxSendAllowed === false ||
        !isToolAllowed(
          resolveSandboxToolPolicyForAgent(
            cfg,
            params.sourceSandboxAgentId ?? params.source.agentId,
          ),
          "sessions_send",
        ))
    ) {
      throw new WorkerSessionSendDeniedError(
        "The sandbox tool policy does not allow sessions_send for this session (tools.sandbox.tools).",
      );
    }
    const scope = resolveSandboxedSessionToolContext({
      cfg,
      agentSessionKey: params.source.sessionKey,
      requesterAgentId: params.source.agentId,
      sandboxed,
    });
    const access = await resolveSessionToolAccess({
      action: "send",
      readConfig: createRuntimeConfigReader(cfg),
      sandboxed,
      requesterAgentId: params.source.agentId,
      requesterSessionKey: scope.effectiveRequesterKey,
      mainSessionKey: scope.mainSessionKey,
      targetAgentId: params.targetAgentId,
      targetSessionKey: params.targetSessionKey,
      // Same derivation as the Gateway send path for a literal exact key.
      authorizationTargetSessionKey: resolveSendAuthorizationTargetSessionKey({
        literalUnscopedMainTarget:
          classifySessionKeyShape(targetKey) === "legacy_or_alias" &&
          (isUnscopedSessionKeySentinel(targetKey) || targetKey.toLowerCase() === scope.mainKey),
        requesterAgentId: params.source.agentId,
        requesterSessionKey: scope.effectiveRequesterKey,
        targetAgentId: params.targetAgentId,
        targetSessionKey: params.targetSessionKey,
      }),
      requesterOwned: false,
      visibility: resolveEffectiveSessionToolsVisibility({ cfg, sandboxed }),
      a2aPolicy: createAgentToAgentPolicy(cfg, { sandboxed }),
      ...(params.callGateway ? { callGateway: params.callGateway } : {}),
    });
    if (!access.allowed) {
      throw new WorkerSessionSendDeniedError(
        formatSessionToolAccessDenial(access, {
          action: "send",
          targetSessionKey: params.targetSessionKey,
        }),
      );
    }
  }
}

export async function resolveWorkerSessionToolTarget(params: {
  source: WorkerSessionToolSource;
  requestedSessionKey: string;
  /** The launched turn's sandbox classification; undefined when unbound. */
  sourceSandboxed?: boolean;
  /** Whether the launched turn's sandbox tool policy offered sessions_send. */
  sourceSandboxSendAllowed?: boolean;
  /** The agent whose sandbox tool policy governs the launched turn. */
  sourceSandboxAgentId?: string;
  callGateway?: AgentToolGatewayRequestCaller;
}): Promise<WorkerSessionToolTarget> {
  const cfg = getRuntimeConfig();
  const readRelatedEntry = (key: string) =>
    readWorkerSessionToolEntry(
      key,
      // Raw lineage keys belong to the source agent unless a fixed store owns them.
      !parseAgentSessionKey(key) &&
        resolvePersistedSessionStoreOwnerForKey(cfg, key).kind === "none"
        ? params.source.agentId
        : undefined,
    );
  const loaded = await readRelatedEntry(params.requestedSessionKey);
  const entry = loaded.entry;
  const targetSessionId = entry?.sessionId;
  if (
    loaded.canonicalKey !== params.requestedSessionKey ||
    !targetSessionId ||
    !entry ||
    entry.archivedAt !== undefined ||
    targetSessionId === params.source.sessionId
  ) {
    throw new Error("Worker sessions_send target is not an exact live session");
  }
  const sourceParent =
    relationKey(params.source.entry.parentSessionKey) ?? relationKey(params.source.entry.spawnedBy);
  const sourceParentId = relationKey(params.source.entry.parentSessionId);
  const targetParent = relationKey(entry.parentSessionKey) ?? relationKey(entry.spawnedBy);
  const targetParentId = relationKey(entry.parentSessionId);
  const parentToChild =
    targetParent === params.source.sessionKey && targetParentId === params.source.sessionId;
  const childToParent = sourceParent === loaded.canonicalKey && sourceParentId === targetSessionId;
  const sharedParentIncarnation = Boolean(
    sourceParent &&
    sourceParentId &&
    sourceParent === targetParent &&
    sourceParentId === targetParentId,
  );
  const parent =
    sharedParentIncarnation && sourceParent && sourceParentId
      ? await readRelatedEntry(sourceParent)
      : undefined;
  const siblingToSibling = Boolean(
    parent &&
    parent.canonicalKey === sourceParent &&
    parent.entry?.sessionId === sourceParentId &&
    parent.entry?.archivedAt === undefined,
  );
  if (!parentToChild && !childToParent && !siblingToSibling) {
    // Outside the exact family the ordinary Gateway rules decide, exactly as
    // for a Gateway-hosted session of the same agent; placement grants nothing.
    await assertWorkerSessionSendPolicy({
      source: params.source,
      targetAgentId: loaded.agentId,
      targetSessionKey: loaded.canonicalKey,
      ...(params.sourceSandboxed !== undefined ? { sourceSandboxed: params.sourceSandboxed } : {}),
      ...(params.sourceSandboxSendAllowed !== undefined
        ? { sourceSandboxSendAllowed: params.sourceSandboxSendAllowed }
        : {}),
      ...(params.sourceSandboxAgentId !== undefined
        ? { sourceSandboxAgentId: params.sourceSandboxAgentId }
        : {}),
      ...(params.callGateway ? { callGateway: params.callGateway } : {}),
    });
    return {
      agentId: loaded.agentId,
      sessionKey: loaded.canonicalKey,
      sessionId: targetSessionId,
      storePath: loaded.storePath,
      authority: "policy",
    };
  }
  // Session identity owns messaging authority. Target turn admission chooses
  // its execution placement, including Gateway-local or reclaimed workers.
  return {
    agentId: loaded.agentId,
    sessionKey: loaded.canonicalKey,
    sessionId: targetSessionId,
    storePath: loaded.storePath,
    authority: "tree",
    ...(siblingToSibling && parent && sourceParent && sourceParentId
      ? {
          topologyParent: {
            agentId: parent.agentId,
            sessionKey: sourceParent,
            sessionId: sourceParentId,
            storePath: parent.storePath,
          },
        }
      : {}),
  };
}

export async function assertWorkerSessionToolChild(params: {
  childSessionKey: string;
  childSessionId: string;
  sourceSessionKey: string;
  sourceSessionId: string;
  targetAgentId: string;
  storePath: string;
}): Promise<void> {
  const loaded = await readWorkerSessionToolEntry(params.childSessionKey, params.targetAgentId);
  const parent =
    relationKey(loaded.entry?.parentSessionKey) ?? relationKey(loaded.entry?.spawnedBy);
  const parentSessionId = relationKey(loaded.entry?.parentSessionId);
  if (
    loaded.canonicalKey !== params.childSessionKey ||
    loaded.storePath !== params.storePath ||
    loaded.entry?.sessionId !== params.childSessionId ||
    loaded.entry.archivedAt !== undefined ||
    parent !== params.sourceSessionKey ||
    parentSessionId !== params.sourceSessionId
  ) {
    throw new Error("Spawned cloud child session incarnation changed");
  }
}
