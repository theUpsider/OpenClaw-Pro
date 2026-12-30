import type { AgentsListResult } from "../../api/types.ts";
import { normalizeAgentLabel } from "./display.ts";

export type AgentTeamSummary = NonNullable<AgentsListResult["teams"]>[number];

export type AgentTeamMember = {
  id: string;
  team?: string;
  name?: string;
  identity?: { name?: string };
};

export type AgentTeamNode<T extends AgentTeamMember = AgentTeamMember> = {
  team: AgentTeamSummary;
  agents: T[];
  children: AgentTeamNode<T>[];
};

export type AgentTeamTree<T extends AgentTeamMember = AgentTeamMember> = {
  roots: AgentTeamNode<T>[];
  ungrouped: T[];
};

export const UNGROUPED_TEAM_KEY = "ungrouped";

export function teamExpansionKey(teamId: string): string {
  return `team:${teamId}`;
}

function compareTeams(left: AgentTeamSummary, right: AgentTeamSummary): number {
  return (
    left.order - right.order ||
    left.label.localeCompare(right.label) ||
    left.id.localeCompare(right.id)
  );
}

function compareMembers<T extends AgentTeamMember>(left: T, right: T): number {
  return (
    normalizeAgentLabel(left).localeCompare(normalizeAgentLabel(right)) ||
    left.id.localeCompare(right.id)
  );
}

/**
 * Builds the display-only two-level team tree (company → department → agents).
 * Unknown or orphaned team references fall back to Ungrouped so no agent disappears.
 */
export function buildAgentTeamTree<T extends AgentTeamMember>(
  teams: readonly AgentTeamSummary[] | undefined,
  agents: readonly T[],
): AgentTeamTree<T> {
  if (!teams || teams.length === 0) {
    return { roots: [], ungrouped: [...agents].toSorted(compareMembers) };
  }
  const sortedTeams = [...teams].toSorted(compareTeams);
  const nodes = new Map<string, AgentTeamNode<T>>();
  for (const team of sortedTeams) {
    if (!nodes.has(team.id)) {
      nodes.set(team.id, { team, agents: [], children: [] });
    }
  }
  const roots: AgentTeamNode<T>[] = [];
  for (const team of sortedTeams) {
    const node = nodes.get(team.id);
    if (!node) {
      continue;
    }
    const parent = team.parent ? nodes.get(team.parent) : undefined;
    if (parent && parent !== node && !parent.team.parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const ungrouped: T[] = [];
  for (const agent of agents) {
    const node = agent.team ? nodes.get(agent.team) : undefined;
    if (node) {
      node.agents.push(agent);
    } else {
      ungrouped.push(agent);
    }
  }
  const prune = (node: AgentTeamNode<T>): AgentTeamNode<T> | undefined => {
    const children = node.children
      .map(prune)
      .filter((child): child is AgentTeamNode<T> => child !== undefined);
    const nodeAgents = [...node.agents].toSorted(compareMembers);
    if (nodeAgents.length === 0 && children.length === 0) {
      return undefined;
    }
    return { team: node.team, agents: nodeAgents, children };
  };
  return {
    roots: roots.map(prune).filter((node): node is AgentTeamNode<T> => node !== undefined),
    ungrouped: ungrouped.toSorted(compareMembers),
  };
}

export function toggleExpandedTeam(expanded: readonly string[], key: string): string[] {
  return expanded.includes(key) ? expanded.filter((entry) => entry !== key) : [...expanded, key];
}
