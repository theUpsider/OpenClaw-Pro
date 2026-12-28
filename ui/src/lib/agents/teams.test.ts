import { describe, expect, it } from "vitest";
import {
  buildAgentTeamTree,
  teamExpansionKey,
  toggleExpandedTeam,
  UNGROUPED_TEAM_KEY,
} from "./teams.ts";

describe("agent team tree", () => {
  it("sorts top-level teams and departments by order, label, and id and keeps Ungrouped separate", () => {
    const tree = buildAgentTeamTree(
      [
        { id: "b", label: "Beta", order: 2 },
        { id: "a", label: "Alpha", order: 1 },
        { id: "b2", label: "Zeta", order: 1, parent: "b" },
        { id: "b1", label: "Beta child", order: 0, parent: "b" },
      ],
      [
        { id: "n", name: "N", team: "b1" },
        { id: "z", name: "Zed", team: "b2" },
        { id: "m", name: "Mid", team: "a" },
        { id: "u", name: "Ungrouped" },
        { id: "orphan", name: "Orphan", team: "missing" },
      ],
    );
    expect(tree.roots.map((node) => node.team.id)).toEqual(["a", "b"]);
    expect(tree.roots[1]?.children.map((node) => node.team.id)).toEqual(["b1", "b2"]);
    expect(tree.roots[1]?.children[0]?.agents.map((agent) => agent.id)).toEqual(["n"]);
    expect(tree.roots[1]?.children[1]?.agents.map((agent) => agent.id)).toEqual(["z"]);
    expect(tree.ungrouped.map((agent) => agent.id)).toEqual(["orphan", "u"]);
  });

  it("prunes empty teams and departments without losing assigned agents", () => {
    const tree = buildAgentTeamTree(
      [
        { id: "empty", label: "Empty", order: 0 },
        { id: "empty-child", label: "Empty child", order: 0, parent: "empty" },
        { id: "filled", label: "Filled", order: 1 },
        { id: "filled-child", label: "Filled child", order: 0, parent: "filled" },
      ],
      [{ id: "worker", name: "Worker", team: "filled-child" }],
    );
    expect(tree.roots.map((node) => node.team.id)).toEqual(["filled"]);
    expect(tree.roots[0]?.children.map((node) => node.team.id)).toEqual(["filled-child"]);
    expect(tree.roots[0]?.children[0]?.agents.map((agent) => agent.id)).toEqual(["worker"]);
  });

  it("keeps flat ungrouped output without teams", () => {
    const tree = buildAgentTeamTree(undefined, [
      { id: "b", name: "B" },
      { id: "a", name: "A" },
    ]);
    expect(tree.roots).toEqual([]);
    expect(tree.ungrouped.map((agent) => agent.id)).toEqual(["a", "b"]);
  });

  it("toggles browser expansion keys without duplicates", () => {
    const key = teamExpansionKey("entwicklung");
    expect(key).toBe("team:entwicklung");
    expect(toggleExpandedTeam([], key)).toEqual([key]);
    expect(toggleExpandedTeam([key], key)).toEqual([]);
    expect(UNGROUPED_TEAM_KEY).toBe("ungrouped");
  });
});
