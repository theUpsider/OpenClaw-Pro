/** Prepares the credential attempts a harness-authorized isolated completion may use. */
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import { reconcileAuthProfileQuotaBlocks } from "./auth-profiles/usage.js";
import type { resolveModelAsync } from "./embedded-agent-runner/model.js";
import type { AgentHarness } from "./harness/types.js";
import { IsolatedCompletionError } from "./isolated-completion-error.js";
import { ensureAuthProfileStoreAsync } from "./model-auth.js";
import {
  createModelCatalogSnapshotView,
  listModelCatalogObservedRoutes,
} from "./model-catalog-view.js";
import { readAdmittedPublishedModelCatalog } from "./prepared-model-runtime.capture.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";
import type { PreparedAgentRuntimeAuthAttempt } from "./runtime-plan/types.js";

export type IsolatedHarnessAuth = {
  model: Model;
  store: Awaited<ReturnType<typeof ensureAuthProfileStoreAsync>>;
  attempts: readonly PreparedAgentRuntimeAuthAttempt[];
};

export function observerSubscriptionError() {
  return new IsolatedCompletionError(
    "unsupported",
    "The session observer requires the exact selected subscription profile and runtime.",
  );
}

const observerSubscriptionRoutes = [
  {
    provider: "openai",
    kind: "model",
    hostApi: "openai-chatgpt-responses",
    harnessId: "codex",
    ownerPluginId: "codex",
  },
  {
    provider: "anthropic",
    kind: "cli",
    backendId: "claude-cli",
    ownerPluginId: "anthropic",
  },
] as const;

export async function prepareObserverSubscription(params: {
  provider: string;
  profileId?: string;
  agentDir: string;
  config: OpenClawConfig;
}) {
  const { provider, profileId, agentDir, config } = params;
  const route = observerSubscriptionRoutes.find((candidate) => candidate.provider === provider);
  if (
    !route ||
    !profileId?.startsWith(provider + ":") ||
    !profileId.slice(provider.length + 1).trim()
  ) {
    throw observerSubscriptionError();
  }
  const store = await ensureAuthProfileStoreAsync(agentDir, {
    profileId,
    readOnly: true,
    allowKeychainPrompt: false,
    config,
  });
  const credential = store.profiles[profileId];
  if (
    credential?.provider !== provider ||
    (credential.type !== "oauth" && credential.type !== "token")
  ) {
    throw observerSubscriptionError();
  }
  // Both authorization owners must plan against the same checked credential.
  return {
    ...route,
    profileId,
    mode: credential.type,
    store: { ...store, profiles: { [profileId]: credential } },
  };
}

export async function prepareIsolatedHarnessAuth(params: {
  subscription?: Awaited<ReturnType<typeof prepareObserverSubscription>>;
  harness: Pick<AgentHarness, "id" | "authBootstrap">;
  provider: string;
  request: { model: string; authProfileId?: string; abortSignal?: AbortSignal };
  context: { config: OpenClawConfig; agentId: string; agentDir: string; workspaceDir: string };
  snapshot: PreparedModelRuntimeSnapshot;
  resolveAuthorizedModel: typeof resolveModelAsync;
  assertCurrent: () => void;
}): Promise<IsolatedHarnessAuth> {
  const { harness, provider, request, context, snapshot, resolveAuthorizedModel, assertCurrent } =
    params;
  const { config, agentDir, workspaceDir } = context;
  const resolution = await resolveAuthorizedModel(provider, request.model, agentDir, config, {
    abortSignal: request.abortSignal,
    assertCurrent,
    selectedModelStores: true,
    preparedModelRuntime: snapshot,
    workspaceDir,
    authProfileId: request.authProfileId,
    skipAgentDiscovery: true,
    allowBundledStaticCatalogFallback: true,
    preferBundledStaticCatalogTransport: true,
  });
  if (!resolution.model) {
    throw new IsolatedCompletionError(
      "runtime-unavailable",
      resolution.error ?? `Unknown isolated completion model ${provider}/${request.model}.`,
    );
  }
  const runtimeModel = resolution.model;
  assertCurrent();
  const authProfileStore =
    params.subscription?.store ??
    (await ensureAuthProfileStoreAsync(agentDir, {
      profileId: request.authProfileId,
      readOnly: true,
      allowKeychainPrompt: false,
      config,
    }));
  const catalog = readAdmittedPublishedModelCatalog(snapshot) ?? snapshot.modelCatalog;
  const variants =
    catalog &&
    createModelCatalogSnapshotView(config, catalog).variantsOf({
      provider: runtimeModel.provider,
      id: runtimeModel.id,
    });
  const authParams = {
    provider: runtimeModel.provider,
    modelId: runtimeModel.id,
    ...(variants
      ? { observedRoutes: listModelCatalogObservedRoutes(variants) }
      : { modelApi: runtimeModel.api, modelBaseUrl: runtimeModel.baseUrl }),
    ...context,
    env: process.env,
    authProfileStore,
    sessionAuthProfileId: request.authProfileId,
    sessionAuthProfileSource: request.authProfileId ? "user" : undefined,
    ...(request.authProfileId ? { allowAuthProfileFallback: false } : {}),
    harnessId: harness.id,
    harnessRuntime: harness.id,
    harnessAuthBootstrap: harness.authBootstrap,
  } satisfies Parameters<typeof prepareAgentRuntimeAuth>[0];
  await reconcileAuthProfileQuotaBlocks(authParams);
  assertCurrent();
  const authAttempts = prepareAgentRuntimeAuth(authParams).attempts;
  if (params.subscription) {
    const { profileId, mode } = params.subscription;
    const attempt = authAttempts.find(
      (candidate) => candidate.kind === "profile" && candidate.profileId === profileId,
    );
    if (
      !attempt ||
      attempt.plan.selectedAuthMode !== mode ||
      attempt.plan.harnessAuthProvider !== provider ||
      attempt.plan.modelRoute?.authRequirement !== "subscription" ||
      attempt.plan.modelRoute.provider !== provider
    ) {
      throw observerSubscriptionError();
    }
    return { model: runtimeModel, store: authProfileStore, attempts: [attempt] };
  }
  return { model: runtimeModel, store: authProfileStore, attempts: authAttempts };
}
