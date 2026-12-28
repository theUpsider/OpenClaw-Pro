import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayAgentRow } from "../api/types.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import "../test-helpers/load-styles.ts";
import "../styles/sidebar-menus.css";

afterEach(() => document.body.replaceChildren());

const agents: GatewayAgentRow[] = [
  { id: "main", name: "Main", team: "haus" },
  { id: "scout", name: "Scout", team: "entwicklung" },
  { id: "loose", name: "Loose" },
];
const teams = [
  { id: "haus", label: "Haus", order: 0 },
  { id: "entwicklung", label: "Entwicklung", order: 1, parent: "haus" },
];

async function frame() {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      resolve();
    });
  });
}

async function mountMenu(expandedTeamIds: string[], menuAgents: GatewayAgentRow[] = agents) {
  const { renderSidebarAgentMenu } = await import("./app-sidebar-agent-menu.tsx");
  const root = document.createElement("div");
  root.className = "sidebar-agent-menu";
  root.style.width = "320px";
  document.body.append(root);
  const onToggleTeam = vi.fn();
  const onCollapseAllTeams = vi.fn();
  const mounted = mountSolid(
    () =>
      renderSidebarAgentMenu({
        activeId: "main",
        openMode: "hover",
        agents: menuAgents,
        identities: new Map(),
        resolveAvatarUrl: (url) => url,
        avatarErrorHandler: () => () => {},
        agentUnreadCount: () => 0,
        teams,
        expandedTeamIds,
        onToggleTeam,
        onCollapseAllTeams,
        position: { x: 0, top: 0 },
        basePath: "",
        rosterMode: true,
        creationDisabledReason: null,
        onShowAllAgents: () => {},
        onCreateAgent: () => {},
        onPointerEnter: () => {},
        onPointerLeave: () => {},
        onAfterShow: () => {},
        onSwitchAgent: () => {},
        onClose: () => {},
        onNavigate: () => {},
      }),
    { container: root },
  );
  flush();
  await frame();
  return { root, onToggleTeam, onCollapseAllTeams, unmount: mounted.unmount };
}

describe.runIf("__vitest_browser__" in globalThis)("sidebar agent menu teams", () => {
  it("starts collapsed with ungrouped last and expands companies then departments", async () => {
    const collapsed = await mountMenu([]);
    const haus = collapsed.root.querySelector<HTMLElement>('[data-team-key="team:haus"]')!;
    expect(haus.getAttribute("aria-expanded")).toBe("false");
    expect(collapsed.root.querySelector('[data-value="agent:main"]')).toBeNull();
    expect(collapsed.root.querySelector('[data-value="agent:scout"]')).toBeNull();
    const headers = [...collapsed.root.querySelectorAll("[data-team-key]")].map((element) =>
      element.getAttribute("data-team-key"),
    );
    expect(headers).toEqual(["team:haus", "ungrouped"]);
    expect(collapsed.root.querySelector('[data-value="team-collapse-all"]')).not.toBeNull();
    haus.click();
    expect(collapsed.onToggleTeam).toHaveBeenCalledWith("team:haus");
    collapsed.unmount();

    const companyOpen = await mountMenu(["team:haus"]);
    expect(
      companyOpen.root
        .querySelector<HTMLElement>('[data-team-key="team:haus"]')!
        .getAttribute("aria-expanded"),
    ).toBe("true");
    const department = companyOpen.root.querySelector<HTMLElement>(
      '[data-team-key="team:entwicklung"]',
    )!;
    expect(department.getAttribute("aria-expanded")).toBe("false");
    expect(companyOpen.root.querySelector('[data-value="agent:main"]')).not.toBeNull();
    expect(companyOpen.root.querySelector('[data-value="agent:scout"]')).toBeNull();
    department.click();
    expect(companyOpen.onToggleTeam).toHaveBeenCalledWith("team:entwicklung");
    companyOpen.unmount();

    const departmentOpen = await mountMenu(["team:haus", "team:entwicklung"]);
    expect(departmentOpen.root.querySelector('[data-value="agent:scout"]')).not.toBeNull();
    expect(departmentOpen.root.querySelector('[data-value="agent:loose"]')).toBeNull();
    departmentOpen.root.querySelector<HTMLElement>('[data-value="team-collapse-all"]')!.click();
    expect(departmentOpen.onCollapseAllTeams).toHaveBeenCalledOnce();
    departmentOpen.unmount();

    const empty = await mountMenu([], []);
    expect(empty.root.querySelector("[data-team-key]")).toBeNull();
    expect(empty.root.querySelector('[data-value="team-collapse-all"]')).toBeNull();
    empty.unmount();
  });
});
