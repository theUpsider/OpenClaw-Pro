import { gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { isValidAgentId, normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { createEffect, createMemo, createSignal, type Accessor } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { getSafeLocalStorage } from "../../local-storage.ts";
import { listPickerAgents, normalizeAgentLabel } from "./display.ts";
import type { AgentTeamSummary } from "./teams.ts";

export type ViewerAgentVisibility = {
  readonly hiddenTeamIds: readonly string[];
  readonly hiddenAgentIds: readonly string[];
};

export type ViewerVisibilitySnapshot = {
  readonly visibility: ViewerAgentVisibility;
  readonly canManage: boolean;
};

export type ViewerVisibilityGateway = Pick<
  ApplicationGateway,
  "connection" | "snapshot" | "subscribe"
>;

type VisibilityAgent = {
  id: string;
  team?: string;
  name?: string;
  identity?: { name?: string };
  pickerHidden?: boolean;
  kind?: "agent" | "system";
};

const STORAGE_PREFIX = "openclaw.control.agentPickerVisibility.v1:";
const TEAM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_STORED_IDS = 500;
export const EMPTY_VIEWER_AGENT_VISIBILITY: ViewerAgentVisibility = {
  hiddenTeamIds: [],
  hiddenAgentIds: [],
};
const EMPTY_VISIBILITY = EMPTY_VIEWER_AGENT_VISIBILITY;
const [storageRevision, setStorageRevision] = createSignal(0);

export function viewerVisibilityStorageKey(gatewayUrl: string, profileId: string): string | null {
  const url = gatewayUrl.trim();
  const profile = profileId.trim();
  if (!url || !profile) {
    return null;
  }
  const scope = gatewayOriginScope(url);
  if (!scope || scope === "default") {
    return null;
  }
  return `${STORAGE_PREFIX}${scope}:${encodeURIComponent(profile)}`;
}

function normalizeTeamIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (ids.length >= MAX_STORED_IDS) {
      break;
    }
    if (typeof item !== "string") {
      continue;
    }
    const id = item.trim();
    if (!TEAM_ID_PATTERN.test(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function normalizeAgentIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (ids.length >= MAX_STORED_IDS) {
      break;
    }
    if (typeof item !== "string" || !isValidAgentId(item)) {
      continue;
    }
    const id = normalizeAgentId(item);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function parseStoredVisibility(raw: string): ViewerAgentVisibility {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return EMPTY_VISIBILITY;
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1) {
      return EMPTY_VISIBILITY;
    }
    return {
      hiddenTeamIds: normalizeTeamIds(record.teams),
      hiddenAgentIds: normalizeAgentIds(record.agents),
    };
  } catch {
    return EMPTY_VISIBILITY;
  }
}

export function loadViewerAgentVisibility(
  gatewayUrl: string,
  profileId: string,
): ViewerAgentVisibility {
  const key = viewerVisibilityStorageKey(gatewayUrl, profileId);
  if (!key) {
    return EMPTY_VISIBILITY;
  }
  try {
    const raw = getSafeLocalStorage()?.getItem(key);
    return raw ? parseStoredVisibility(raw) : EMPTY_VISIBILITY;
  } catch {
    return EMPTY_VISIBILITY;
  }
}

function saveViewerAgentVisibility(
  gatewayUrl: string,
  profileId: string,
  visibility: ViewerAgentVisibility,
): boolean {
  const key = viewerVisibilityStorageKey(gatewayUrl, profileId);
  const storage = getSafeLocalStorage();
  if (
    !key ||
    !storage ||
    visibility.hiddenAgentIds.length > MAX_STORED_IDS ||
    visibility.hiddenTeamIds.length > MAX_STORED_IDS
  ) {
    return false;
  }
  try {
    if (visibility.hiddenTeamIds.length === 0 && visibility.hiddenAgentIds.length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(
        key,
        JSON.stringify({
          version: 1,
          teams: [...visibility.hiddenTeamIds],
          agents: [...visibility.hiddenAgentIds],
        }),
      );
    }
    setStorageRevision((value) => value + 1);
    return true;
  } catch {
    return false;
  }
}

function resolveViewerVisibilityScope(gateway: ViewerVisibilityGateway | undefined) {
  const profileId = gateway?.snapshot?.selfUser?.id?.trim();
  const gatewayUrl = gateway?.connection?.gatewayUrl?.trim();
  if (!profileId || !gatewayUrl) {
    return null;
  }
  return { gatewayUrl, profileId };
}

export function viewerVisibilityStateForGateway(
  gateway: ViewerVisibilityGateway | undefined,
): ViewerVisibilitySnapshot {
  const scope = resolveViewerVisibilityScope(gateway);
  if (
    !scope ||
    !viewerVisibilityStorageKey(scope.gatewayUrl, scope.profileId) ||
    !getSafeLocalStorage()
  ) {
    return { visibility: EMPTY_VISIBILITY, canManage: false };
  }
  return {
    visibility: loadViewerAgentVisibility(scope.gatewayUrl, scope.profileId),
    canManage: true,
  };
}

export function createViewerAgentVisibility(
  gateway: () => ViewerVisibilityGateway | undefined,
): Accessor<ViewerVisibilitySnapshot> {
  const [revision, setRevision] = createSignal(0);
  createEffect(
    () => gateway(),
    (current) => {
      if (!current) {
        return;
      }
      let scope = resolveViewerVisibilityScope(current);
      const onStorage = (event: StorageEvent) => {
        if (
          scope &&
          (event.key === null ||
            event.key === viewerVisibilityStorageKey(scope.gatewayUrl, scope.profileId))
        ) {
          setRevision((value) => value + 1);
        }
      };
      // Gateway notifications also include session traffic, which cannot change these settings.
      const stop = current.subscribe(() => {
        const next = resolveViewerVisibilityScope(current);
        if (scope?.profileId !== next?.profileId || scope?.gatewayUrl !== next?.gatewayUrl) {
          scope = next;
          setRevision((value) => value + 1);
        }
      });
      if (typeof window === "undefined") {
        return stop;
      }
      window.addEventListener("storage", onStorage);
      return () => {
        window.removeEventListener("storage", onStorage);
        stop();
      };
    },
  );
  return createMemo(() => {
    revision();
    storageRevision();
    return viewerVisibilityStateForGateway(gateway());
  });
}

function updateViewerAgentVisibility(
  gateway: ViewerVisibilityGateway | undefined,
  update: (current: ViewerAgentVisibility) => ViewerAgentVisibility,
): boolean {
  const scope = resolveViewerVisibilityScope(gateway);
  if (!scope) {
    return false;
  }
  const current = loadViewerAgentVisibility(scope.gatewayUrl, scope.profileId);
  return saveViewerAgentVisibility(scope.gatewayUrl, scope.profileId, update(current));
}

export function setViewerAgentHidden(
  gateway: ViewerVisibilityGateway | undefined,
  agentId: string,
  hidden: boolean,
): boolean {
  if (!isValidAgentId(agentId)) {
    return false;
  }
  const id = normalizeAgentId(agentId);
  return updateViewerAgentVisibility(gateway, (current) => {
    const hiddenAgentIds = new Set(current.hiddenAgentIds);
    if (hidden) {
      hiddenAgentIds.add(id);
    } else {
      hiddenAgentIds.delete(id);
    }
    return {
      hiddenTeamIds: [...current.hiddenTeamIds],
      hiddenAgentIds: [...hiddenAgentIds],
    };
  });
}

function teamSubtreeIds(
  teams: readonly AgentTeamSummary[] | undefined,
  teamId: string,
): Set<string> {
  const subtree = new Set([teamId]);
  if (!teams?.length) {
    return subtree;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const team of teams) {
      if (team.parent && subtree.has(team.parent) && !subtree.has(team.id)) {
        subtree.add(team.id);
        changed = true;
      }
    }
  }
  return subtree;
}

export function setViewerTeamHidden(
  gateway: ViewerVisibilityGateway | undefined,
  teamId: string,
  hidden: boolean,
  teams?: readonly AgentTeamSummary[],
): boolean {
  const id = teamId.trim();
  if (!TEAM_ID_PATTERN.test(id)) {
    return false;
  }
  const subtree = teamSubtreeIds(teams, id);
  return updateViewerAgentVisibility(gateway, (current) => {
    const hiddenTeamIds = new Set(current.hiddenTeamIds);
    for (const entry of subtree) {
      if (hidden) {
        hiddenTeamIds.add(entry);
      } else {
        hiddenTeamIds.delete(entry);
      }
    }
    return {
      hiddenTeamIds: [...hiddenTeamIds],
      hiddenAgentIds: [...current.hiddenAgentIds],
    };
  });
}

export function clearViewerHidden(gateway: ViewerVisibilityGateway | undefined): boolean {
  return updateViewerAgentVisibility(gateway, () => EMPTY_VISIBILITY);
}

function resolveHiddenTeamIds(
  teams: readonly AgentTeamSummary[] | undefined,
  hiddenTeamIds: readonly string[],
): Set<string> {
  const hidden = new Set(hiddenTeamIds);
  if (!teams?.length) {
    return hidden;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const team of teams) {
      if (team.parent && hidden.has(team.parent) && !hidden.has(team.id)) {
        hidden.add(team.id);
        changed = true;
      }
    }
  }
  return hidden;
}

function agentKey(agentId: string): string | null {
  return isValidAgentId(agentId) ? normalizeAgentId(agentId) : null;
}

export function filterViewerVisibleAgents<T extends { id: string; team?: string }>(
  agents: readonly T[],
  teams: readonly AgentTeamSummary[] | undefined,
  visibility: ViewerAgentVisibility | undefined,
): T[] {
  if (
    !visibility ||
    (visibility.hiddenTeamIds.length === 0 && visibility.hiddenAgentIds.length === 0)
  ) {
    return [...agents];
  }
  const hiddenTeams = resolveHiddenTeamIds(teams, visibility.hiddenTeamIds);
  const hiddenAgents = new Set(
    visibility.hiddenAgentIds.map(agentKey).filter((id): id is string => id !== null),
  );
  return agents.filter((agent) => {
    if (agent.team && hiddenTeams.has(agent.team)) {
      return false;
    }
    const id = agentKey(agent.id);
    return id === null || !hiddenAgents.has(id);
  });
}

export function listViewerPickerAgents<T extends VisibilityAgent>(
  agents: readonly T[],
  teams: readonly AgentTeamSummary[] | undefined,
  visibility: ViewerAgentVisibility | undefined,
): T[] {
  return filterViewerVisibleAgents(listPickerAgents(agents), teams, visibility);
}

function compareTeams(left: AgentTeamSummary, right: AgentTeamSummary): number {
  return (
    left.order - right.order ||
    left.label.localeCompare(right.label) ||
    left.id.localeCompare(right.id)
  );
}

export function hiddenTeamEntries(
  teams: readonly AgentTeamSummary[] | undefined,
  agents: readonly VisibilityAgent[],
  visibility: ViewerAgentVisibility | undefined,
): AgentTeamSummary[] {
  if (!teams?.length || !visibility || visibility.hiddenTeamIds.length === 0) {
    return [];
  }
  const hidden = resolveHiddenTeamIds(teams, visibility.hiddenTeamIds);
  const pickerAgents = listPickerAgents(agents);
  return [...teams].toSorted(compareTeams).filter((team) => {
    if (!hidden.has(team.id)) {
      return false;
    }
    // resolveHiddenTeamIds already includes every descendant of a hidden ancestor.
    if (team.parent && hidden.has(team.parent)) {
      return false;
    }
    const subtree = teamSubtreeIds(teams, team.id);
    return pickerAgents.some((agent) => agent.team && subtree.has(agent.team));
  });
}

export function hiddenAgentEntries<T extends VisibilityAgent>(
  agents: readonly T[],
  teams: readonly AgentTeamSummary[] | undefined,
  visibility: ViewerAgentVisibility | undefined,
): T[] {
  if (!visibility || visibility.hiddenAgentIds.length === 0) {
    return [];
  }
  const hiddenTeams = resolveHiddenTeamIds(teams, visibility.hiddenTeamIds);
  const hiddenAgents = new Set(
    visibility.hiddenAgentIds.map(agentKey).filter((id): id is string => id !== null),
  );
  return listPickerAgents(agents)
    .filter((agent) => {
      const id = agentKey(agent.id);
      return id !== null && hiddenAgents.has(id) && !(agent.team && hiddenTeams.has(agent.team));
    })
    .toSorted(
      (left, right) =>
        normalizeAgentLabel(left).localeCompare(normalizeAgentLabel(right)) ||
        left.id.localeCompare(right.id),
    );
}
