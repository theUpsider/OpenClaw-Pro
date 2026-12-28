export function filterAgentTeamsForVisibleAgents<TTeam extends { id: string; parent?: string }>(
  teams: readonly TTeam[] | undefined,
  agents: readonly { team?: string }[],
): TTeam[] {
  if (!teams?.length) {
    return [];
  }
  const teamsById = new Map(teams.map((team) => [team.id, team]));
  const visibleIds = new Set<string>();
  for (const agent of agents) {
    let teamId = agent.team;
    while (teamId && !visibleIds.has(teamId)) {
      const team = teamsById.get(teamId);
      if (!team) {
        break;
      }
      visibleIds.add(teamId);
      teamId = team.parent;
    }
  }
  return teams.filter((team) => visibleIds.has(team.id));
}
