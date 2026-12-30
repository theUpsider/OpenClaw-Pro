import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  clearViewerHidden,
  filterViewerVisibleAgents,
  hiddenAgentEntries,
  hiddenTeamEntries,
  listViewerPickerAgents,
  loadViewerAgentVisibility,
  setViewerAgentHidden,
  setViewerTeamHidden,
  viewerVisibilityStateForGateway,
  viewerVisibilityStorageKey,
  type ViewerVisibilityGateway,
} from "./viewer-visibility.ts";

const teams = [
  { id: "haus", label: "Haus", order: 0 },
  { id: "entwicklung", label: "Entwicklung", order: 1, parent: "haus" },
  { id: "ops", label: "Ops", order: 2, parent: "haus" },
];
const agents = [
  { id: "main", name: "Main", team: "haus" },
  { id: "scout", name: "Scout", team: "entwicklung" },
  { id: "runner", name: "Runner", team: "ops" },
  { id: "loose", name: "Loose" },
  { id: "hidden-worker", name: "Hidden worker", team: "haus", pickerHidden: true },
];

function fakeGateway(
  profileId: string | null,
  gatewayUrl = "ws://gateway.example/rpc",
  token = "synthetic-token",
): ViewerVisibilityGateway {
  return {
    connection: { gatewayUrl, token, password: "synthetic-password" },
    snapshot: { selfUser: profileId ? { id: profileId, name: profileId } : null },
    subscribe: () => () => undefined,
  } as unknown as ViewerVisibilityGateway;
}

describe("viewer agent visibility", () => {
  let storage: Storage;

  beforeEach(() => {
    storage = createStorageMock();
    vi.stubGlobal("localStorage", storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("disables personal controls without browser storage", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(viewerVisibilityStateForGateway(fakeGateway("profile-ada")).canManage).toBe(false);
    expect(setViewerAgentHidden(fakeGateway("profile-ada"), "runner", true)).toBe(false);
  });

  it("does not walk cyclic ancestors when restoring a hidden department", () => {
    const malformed = [
      { id: "haus", label: "Haus", order: 0, parent: "entwicklung" },
      { id: "entwicklung", label: "Entwicklung", order: 1, parent: "haus" },
      teams[2]!,
    ];
    expect(
      hiddenTeamEntries(malformed, agents, { hiddenTeamIds: ["ops"], hiddenAgentIds: [] }),
    ).toEqual([teams[2]]);
  });

  it("does not overwrite a full preference list with a truncated update", () => {
    const key = viewerVisibilityStorageKey("ws://gateway.example/rpc", "profile-ada")!;
    const saved = JSON.stringify({
      version: 1,
      teams: [],
      agents: Array.from({ length: 500 }, (_, i) => "worker-" + i),
    });
    storage.setItem(key, saved);
    expect(setViewerAgentHidden(fakeGateway("profile-ada"), "runner", true)).toBe(false);
    expect(storage.getItem(key)).toBe(saved);
  });

  it("keeps hidden companies and their departments scoped to gateway and authenticated profile", () => {
    const gateway = fakeGateway("profile-ada");
    expect(setViewerTeamHidden(gateway, "haus", true, teams)).toBe(true);

    const visibility = loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-ada");
    expect(visibility.hiddenTeamIds).toEqual(["haus", "entwicklung", "ops"]);
    expect(visibility.hiddenAgentIds).toEqual([]);
    expect(filterViewerVisibleAgents(agents, teams, visibility).map((agent) => agent.id)).toEqual([
      "loose",
    ]);
    expect(hiddenTeamEntries(teams, agents, visibility).map((team) => team.id)).toEqual(["haus"]);
    expect(hiddenAgentEntries(agents, teams, visibility)).toEqual([]);

    expect(loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-sam")).toEqual({
      hiddenTeamIds: [],
      hiddenAgentIds: [],
    });
    expect(loadViewerAgentVisibility("ws://other.example/rpc", "profile-ada")).toEqual({
      hiddenTeamIds: [],
      hiddenAgentIds: [],
    });
    expect(viewerVisibilityStateForGateway(fakeGateway(null))).toEqual({
      visibility: { hiddenTeamIds: [], hiddenAgentIds: [] },
      canManage: false,
    });
    expect(setViewerAgentHidden(fakeGateway(null), "scout", true)).toBe(false);

    const storedKeys = Array.from({ length: storage.length }, (_, index) =>
      storage.key(index),
    ).filter((key): key is string => key !== null);
    expect(storedKeys).toHaveLength(1);
    expect(storedKeys[0]).toContain("ws://gateway.example/rpc:profile-ada");
    expect(storedKeys[0]).not.toContain("synthetic-token");
    expect(storage.getItem(storedKeys[0]!)).not.toContain("synthetic-password");
  });

  it("hides and restores individual agents without touching team settings", () => {
    const gateway = fakeGateway("profile-ada");
    setViewerTeamHidden(gateway, "ops", true, teams);
    expect(setViewerAgentHidden(gateway, "scout", true)).toBe(true);

    const visibility = loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-ada");
    expect(visibility.hiddenAgentIds).toEqual(["scout"]);
    expect(visibility.hiddenTeamIds).toEqual(["ops"]);
    expect(hiddenAgentEntries(agents, teams, visibility).map((agent) => agent.id)).toEqual([
      "scout",
    ]);
    expect(hiddenTeamEntries(teams, agents, visibility).map((team) => team.id)).toEqual(["ops"]);

    expect(setViewerAgentHidden(gateway, "scout", false)).toBe(true);
    expect(
      hiddenAgentEntries(
        agents,
        teams,
        loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-ada"),
      ),
    ).toEqual([]);
    expect(
      loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-ada").hiddenTeamIds,
    ).toEqual(["ops"]);

    expect(setViewerTeamHidden(gateway, "ops", false, teams)).toBe(true);
    expect(loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-ada")).toEqual({
      hiddenTeamIds: [],
      hiddenAgentIds: [],
    });
    expect(storage.length).toBe(0);
  });

  it("ignores malformed, invalid, unconfigured, and globally picker-hidden entries", () => {
    const key = viewerVisibilityStorageKey("ws://gateway.example/rpc", "profile-ada")!;
    storage.setItem(key, "{");
    expect(loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-ada")).toEqual({
      hiddenTeamIds: [],
      hiddenAgentIds: [],
    });

    storage.setItem(
      key,
      JSON.stringify({
        version: 1,
        teams: ["missing", "HAUS", 4, "../escape"],
        agents: ["scout", "hidden-worker", "bad id", 2, "scout"],
      }),
    );
    const visibility = loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-ada");
    expect(visibility).toEqual({
      hiddenTeamIds: ["missing"],
      hiddenAgentIds: ["scout", "hidden-worker"],
    });
    expect(hiddenTeamEntries(teams, agents, visibility)).toEqual([]);
    expect(hiddenAgentEntries(agents, teams, visibility).map((agent) => agent.id)).toEqual([
      "scout",
    ]);
    expect(listViewerPickerAgents(agents, teams, visibility).map((agent) => agent.id)).toEqual([
      "main",
      "runner",
      "loose",
    ]);

    storage.setItem(key, JSON.stringify({ version: 1, teams: ["missing"], agents: [] }));
    const unconfigured = loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-ada");
    expect(filterViewerVisibleAgents(agents, teams, unconfigured)).toHaveLength(agents.length);
    expect(hiddenTeamEntries(teams, agents, unconfigured)).toEqual([]);
  });

  it("does not show a hidden team whose only agents are globally picker-hidden", () => {
    const visibility = {
      hiddenTeamIds: ["research"],
      hiddenAgentIds: [],
    };
    const research = [{ id: "research", label: "Research", order: 0 }];
    expect(
      hiddenTeamEntries(
        research,
        [{ id: "hidden-worker", name: "Hidden", team: "research", pickerHidden: true }],
        visibility,
      ),
    ).toEqual([]);
  });

  it("clears all profile-scoped hidden entries without affecting another profile", () => {
    const ada = fakeGateway("profile-ada");
    const sam = fakeGateway("profile-sam");
    setViewerTeamHidden(ada, "haus", true, teams);
    setViewerAgentHidden(sam, "loose", true);

    expect(clearViewerHidden(ada)).toBe(true);
    expect(loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-ada")).toEqual({
      hiddenTeamIds: [],
      hiddenAgentIds: [],
    });
    expect(loadViewerAgentVisibility("ws://gateway.example/rpc", "profile-sam")).toEqual({
      hiddenTeamIds: [],
      hiddenAgentIds: ["loose"],
    });
  });
});
