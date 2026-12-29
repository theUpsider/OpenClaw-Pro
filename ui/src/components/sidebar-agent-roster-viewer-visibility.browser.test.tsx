import { expect, it, vi } from "vitest";
import {
  loadViewerAgentVisibility,
  setViewerAgentHidden,
  setViewerTeamHidden,
} from "../lib/agents/viewer-visibility.ts";
import {
  mountRoster,
  roster,
  settleRoster,
} from "../test-helpers/app-sidebar-cases/roster.test-support.ts";
import { setupSidebarTest } from "../test-helpers/app-sidebar-setup.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";

setupSidebarTest();

const teams = [
  { id: "haus", label: "Haus", order: 0 },
  { id: "entwicklung", label: "Entwicklung", order: 1, parent: "haus" },
];
const teamAgents = {
  ...roster,
  teams,
  agents: [
    { id: "main", name: "Main", team: "haus" },
    { id: "scout", name: "Scout", team: "entwicklung" },
    { id: "loose", name: "Loose" },
    { id: "hidden-worker", name: "Hidden worker", team: "haus", pickerHidden: true },
  ],
};

async function prepareRoster(profileId = "profile-ada") {
  const mounted = await mountRoster(teamAgents);
  mounted.gatewayHarness.publish({ selfUser: { id: profileId, name: profileId } });
  mounted.context.navigation.update({
    pinnedAgentIds: ["main", "scout", "loose", "hidden-worker"],
  });
  mounted.sidebar.sidebarAgentsMode = "roster";
  await settleRoster(mounted.sidebar);
  await waitForSolid(() =>
    expect(mounted.sidebar.querySelector('[data-team-key="team:haus"]')).not.toBeNull(),
  );
  return mounted;
}

it("filters viewer-hidden companies and workers from team mode and pins without touching data", async () => {
  const { sidebar, context, gatewayHarness, request } = await prepareRoster();
  expect(sidebar.querySelector('[data-pinned-agent="hidden-worker"]')).toBeNull();
  const calls = request.mock.calls.length;

  expect(setViewerTeamHidden(gatewayHarness.gateway, "haus", true, teams)).toBe(true);
  await waitForSolid(() => {
    expect(sidebar.querySelector('[data-team-key="team:haus"]')).toBeNull();
    expect(sidebar.querySelector('[data-pinned-agent="main"]')).toBeNull();
    expect(sidebar.querySelector('[data-pinned-agent="scout"]')).toBeNull();
    expect(sidebar.querySelector('[data-restore-team="haus"]')).not.toBeNull();
  });
  expect(sidebar.querySelector('[data-pinned-agent="loose"]')).not.toBeNull();
  expect(context.agents.state.agentsList?.agents.some((agent) => agent.id === "main")).toBe(true);
  expect(context.sessions.state.result?.sessions.some((row) => row.agentId === "main")).toBe(true);
  expect(request.mock.calls).toHaveLength(calls);

  sidebar.querySelector<HTMLButtonElement>('[data-restore-team="haus"]')!.click();
  await waitForSolid(() => {
    expect(sidebar.querySelector('[data-team-key="team:haus"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-restore-team="haus"]')).toBeNull();
    expect(sidebar.querySelector('[data-pinned-agent="main"]')).not.toBeNull();
  });

  expect(setViewerAgentHidden(gatewayHarness.gateway, "loose", true)).toBe(true);
  await waitForSolid(() => {
    expect(sidebar.querySelector('[data-pinned-agent="loose"]')).toBeNull();
    expect(sidebar.querySelector('[data-restore-agent="loose"]')).not.toBeNull();
  });
  sidebar.querySelector<HTMLButtonElement>('[data-restore-agent="loose"]')!.click();
  await waitForSolid(() => {
    expect(sidebar.querySelector('[data-pinned-agent="loose"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-restore-agent="loose"]')).toBeNull();
  });
});

it("keeps restore reachable when everything is hidden and isolates profiles in one browser", async () => {
  const { sidebar, context, gatewayHarness } = await prepareRoster();
  setViewerTeamHidden(gatewayHarness.gateway, "haus", true, teams);
  setViewerAgentHidden(gatewayHarness.gateway, "loose", true);
  await waitForSolid(() => {
    expect(sidebar.querySelectorAll("[data-agent-group]")).toHaveLength(0);
    expect(sidebar.querySelector('[data-restore-team="haus"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-restore-agent="loose"]')).not.toBeNull();
    expect(sidebar.querySelector("[data-show-all-hidden]")).not.toBeNull();
  });

  sidebar.querySelector<HTMLButtonElement>("[data-show-all-hidden]")!.click();
  await waitForSolid(() => {
    expect(sidebar.querySelector('[data-team-key="team:haus"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-pinned-agent="main"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-restore-team="haus"]')).toBeNull();
  });

  setViewerTeamHidden(gatewayHarness.gateway, "haus", true, teams);
  setViewerAgentHidden(gatewayHarness.gateway, "scout", true);
  await waitForSolid(() =>
    expect(sidebar.querySelector('[data-restore-team="haus"]')).not.toBeNull(),
  );
  gatewayHarness.publish({ selfUser: { id: "profile-sam", name: "Sam" } });
  await waitForSolid(() => {
    expect(sidebar.querySelector('[data-team-key="team:haus"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-pinned-agent="main"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-restore-team="haus"]')).toBeNull();
  });
  expect(loadViewerAgentVisibility("ws://gateway.test", "profile-ada").hiddenTeamIds).toEqual([
    "haus",
    "entwicklung",
  ]);
  expect(context.agents.state.agentsList?.agents.some((agent) => agent.id === "scout")).toBe(true);
});

it("hides and restores a company through the workspace agent menu", async () => {
  const { sidebar } = await prepareRoster();
  sidebar.querySelector<HTMLButtonElement>(".sidebar-workspace-header__main")!.click();
  await vi.waitFor(() =>
    expect(document.querySelector<HTMLElement>(".sidebar-agent-menu")).not.toBeNull(),
  );
  await vi.waitFor(() =>
    expect(document.querySelector<HTMLButtonElement>('[data-hide-team="haus"]')).not.toBeNull(),
  );
  document.querySelector<HTMLButtonElement>('[data-hide-team="haus"]')!.click();
  await vi.waitFor(() => {
    expect(sidebar.querySelector('[data-team-key="team:haus"]')).toBeNull();
    expect(
      document.querySelector<HTMLElement>('.sidebar-agent-menu [data-value="restore-team:haus"]'),
    ).not.toBeNull();
  });
  document
    .querySelector<HTMLElement>('.sidebar-agent-menu [data-value="restore-team:haus"]')!
    .click();
  await vi.waitFor(() => {
    expect(sidebar.querySelector('[data-team-key="team:haus"]')).not.toBeNull();
    expect(
      document.querySelector<HTMLElement>('.sidebar-agent-menu [data-value="restore-team:haus"]'),
    ).toBeNull();
  });
});
