import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayAgentRow } from "../api/types.ts";
import {
  createViewerAgentVisibility,
  loadViewerAgentVisibility,
  setViewerAgentHidden,
  setViewerTeamHidden,
  type ViewerVisibilityGateway,
} from "../lib/agents/viewer-visibility.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import "../test-helpers/load-styles.ts";
import "../styles/sidebar-menus.css";

const teams = [
  { id: "haus", label: "Haus", order: 0 },
  { id: "entwicklung", label: "Entwicklung", order: 1, parent: "haus" },
];
const agents: GatewayAgentRow[] = [
  { id: "main", name: "Main", team: "haus" },
  { id: "scout", name: "Scout", team: "entwicklung" },
  { id: "loose", name: "Loose" },
  { id: "hidden-worker", name: "Hidden worker", team: "haus", pickerHidden: true },
];

function createVisibilityGateway(profileId: string | null) {
  let snapshot = {
    selfUser: profileId ? { id: profileId, name: profileId } : null,
  };
  const listeners = new Set<() => void>();
  const gateway = {
    connection: { gatewayUrl: "ws://gateway.test", token: "", password: "" },
    get snapshot() {
      return snapshot;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as ViewerVisibilityGateway;
  return {
    gateway,
    setProfile(next: string | null) {
      snapshot = { selfUser: next ? { id: next, name: next } : null };
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

async function frame() {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function mountMenu(options: {
  profileId?: string | null;
  teams?: typeof teams;
  menuAgents?: GatewayAgentRow[];
}) {
  const { renderSidebarAgentMenu } = await import("./app-sidebar-agent-menu.tsx");
  const gateway = createVisibilityGateway(options.profileId ?? "profile-ada");
  const [expanded, setExpanded] = createSignal<string[]>([]);
  const root = document.createElement("div");
  root.className = "sidebar-agent-menu";
  root.style.width = "320px";
  document.body.append(root);
  const mounted = mountSolid(
    () => {
      const visibility = createViewerAgentVisibility(() => gateway.gateway);
      return renderSidebarAgentMenu({
        activeId: "main",
        openMode: "hover",
        agents: options.menuAgents ?? agents,
        identities: new Map(),
        resolveAvatarUrl: (url) => url,
        avatarErrorHandler: () => () => {},
        agentUnreadCount: () => 0,
        teams: options.teams,
        get expandedTeamIds() {
          return expanded();
        },
        viewerVisibility: visibility,
        onToggleTeam: (key) =>
          setExpanded((previous) =>
            previous.includes(key) ? previous.filter((entry) => entry !== key) : [...previous, key],
          ),
        onCollapseAllTeams: () => setExpanded([]),
        onSetViewerAgentHidden: (agentId, hidden) => {
          setViewerAgentHidden(gateway.gateway, agentId, hidden);
        },
        onSetViewerTeamHidden: (teamId, hidden) => {
          setViewerTeamHidden(gateway.gateway, teamId, hidden, options.teams);
        },
        onShowAllViewerHidden: () => {
          setViewerAgentHidden(gateway.gateway, "main", false);
          setViewerAgentHidden(gateway.gateway, "loose", false);
          setViewerTeamHidden(gateway.gateway, "haus", false, options.teams);
        },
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
      });
    },
    { container: root },
  );
  flush();
  await frame();
  return { root, gateway, ...mounted };
}

function viewerStorageKeys(): string[] {
  return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).filter(
    (key): key is string => key?.startsWith("openclaw.control.agentPickerVisibility.v1:") ?? false,
  );
}

beforeEach(() => {
  for (const key of viewerStorageKeys()) {
    localStorage.removeItem(key);
  }
});

afterEach(() => {
  document.body.replaceChildren();
  for (const key of viewerStorageKeys()) {
    localStorage.removeItem(key);
  }
});

describe.runIf("__vitest_browser__" in globalThis)("sidebar agent menu viewer visibility", () => {
  it("allows keyboard navigation to an offscreen agent and fills its avatar without moving the row", async () => {
    const { userEvent } = await import("vitest/browser");
    const menuAgents = Array.from({ length: 100 }, (_, i) => ({
      id: i === 0 ? "main" : "worker-" + i,
      name: "Worker " + String(i).padStart(2, "0"),
    }));
    const { root, unmount } = await mountMenu({ menuAgents });
    try {
      const entries = root.querySelectorAll<HTMLElement>(
        ".sidebar-agent-menu__agent-switch.agent-select__option",
      );
      expect(entries).toHaveLength(100);
      const last = entries[99]!;
      const slot = last.querySelector<HTMLElement>(".sidebar-agent-menu__agent-avatar")!;
      // Wait for the entrance scale, which changes screen coordinates independently of layout.
      await Promise.all(
        root
          .getAnimations({ subtree: true })
          .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
          .map((a) => a.finished.catch(() => {})),
      );
      const height = last.getBoundingClientRect().height;
      expect(height).toBeGreaterThan(0);
      entries[98]!.focus();
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(last);
        expect(slot.childElementCount).toBeGreaterThan(0);
        expect(slot.getBoundingClientRect().width).toBeGreaterThan(0);
      });
      expect(last.getBoundingClientRect().height).toBe(height);
      await userEvent.keyboard("{ArrowUp}");
      expect(document.activeElement).toBe(entries[98]);
    } finally {
      unmount();
    }
  });

  it("preserves the layout of two-line agent labels while loading an avatar", async () => {
    const menuAgents = Array.from({ length: 100 }, (_, i) => ({
      id: i === 0 ? "main" : "worker-" + i,
      name:
        "Worker in the department of information management with a long name " +
        String(i).padStart(2, "0"),
    }));
    const { root, unmount } = await mountMenu({ menuAgents });
    try {
      const entries = root.querySelectorAll<HTMLElement>(
        ".sidebar-agent-menu__agent-switch.agent-select__option",
      );
      expect(entries).toHaveLength(100);
      const last = entries[99]!;
      const slot = last.querySelector<HTMLElement>(".sidebar-agent-menu__agent-avatar")!;
      const list = last.closest<HTMLElement>(".sidebar-agent-menu__agent-list")!;
      list.style.setProperty("--control-ui-text-scale", "1.4");
      await Promise.all(
        root
          .getAnimations({ subtree: true })
          .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
          .map((a) => a.finished.catch(() => {})),
      );
      const height = last.getBoundingClientRect().height;
      const total = list.scrollHeight;
      expect(slot.childElementCount).toBe(0);
      last.focus();
      last.scrollIntoView({ block: "nearest" });
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(last);
        expect(slot.childElementCount).toBeGreaterThan(0);
      });
      expect(last.getBoundingClientRect().height).toBe(height);
      expect(list.scrollHeight).toBe(total);
      expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        list.getBoundingClientRect().bottom + 1,
      );
    } finally {
      unmount();
    }
  });

  it("keeps keyboard focus through hiding and restoring a team", async () => {
    const { userEvent } = await import("vitest/browser");
    const { root, unmount } = await mountMenu({ teams });
    try {
      const hide = root.querySelector<HTMLButtonElement>('[data-hide-team="haus"]')!;
      hide.focus();
      await userEvent.keyboard("{Enter}");
      await frame();
      const restore = root.querySelector<HTMLElement>('[data-value="restore-team:haus"]');
      expect(restore).not.toBeNull();
      expect(document.activeElement).toBe(restore);
      await userEvent.keyboard("{Enter}");
      await frame();
      const team = root.querySelector('[data-team-key="team:haus"]');
      expect(team).not.toBeNull();
      expect(document.activeElement).toBe(team);
    } finally {
      unmount();
    }
  });

  it("hides a company and worker and keeps restore controls reachable when everything is hidden", async () => {
    const { root, gateway, unmount } = await mountMenu({ teams });
    try {
      expect(root.querySelector('[data-value="agent:hidden-worker"]')).toBeNull();
      const hideCompany = root.querySelector<HTMLButtonElement>('[data-hide-team="haus"]')!;
      expect(hideCompany).not.toBeNull();
      hideCompany.click();
      await frame();
      expect(root.querySelector('[data-team-key="team:haus"]')).toBeNull();
      expect(root.querySelector('[data-value="restore-team:haus"]')).not.toBeNull();
      expect(root.querySelector('[data-value="agent:main"]')).toBeNull();

      root.querySelector<HTMLElement>('[data-team-key="ungrouped"]')!.click();
      await frame();
      const hideLoose = root.querySelector<HTMLButtonElement>(
        'button[aria-label="Hide Loose from pickers"]',
      )!;
      expect(hideLoose).not.toBeNull();
      hideLoose.click();
      await frame();
      expect(root.querySelector("[data-team-key]")).toBeNull();
      expect(root.querySelector('[data-value="restore-team:haus"]')).not.toBeNull();
      expect(root.querySelector('[data-value="restore-agent:loose"]')).not.toBeNull();
      expect(root.querySelector('[data-value="restore-agent:hidden-worker"]')).toBeNull();
      expect(root.querySelector('[data-value="show-all-hidden"]')).not.toBeNull();

      root.querySelector<HTMLElement>('[data-value="restore-team:haus"]')!.click();
      await frame();
      expect(root.querySelector('[data-team-key="team:haus"]')).not.toBeNull();
      expect(root.querySelector('[data-value="restore-team:haus"]')).toBeNull();
      root.querySelector<HTMLElement>('[data-value="restore-agent:loose"]')!.click();
      await frame();
      expect(root.querySelector('[data-value="hidden-title"]')).toBeNull();
      expect(loadViewerAgentVisibility("ws://gateway.test", "profile-ada")).toEqual({
        hiddenTeamIds: [],
        hiddenAgentIds: [],
      });
      expect(gateway.gateway.snapshot.selfUser?.id).toBe("profile-ada");
    } finally {
      unmount();
    }
  });

  it("hides and restores individual workers without configured teams", async () => {
    const { root, unmount } = await mountMenu({ menuAgents: agents.slice(2, 3) });
    try {
      const hide = root.querySelector<HTMLButtonElement>(
        'button[aria-label="Hide Loose from pickers"]',
      )!;
      hide.click();
      await frame();
      expect(root.querySelector('[data-value="agent:loose"]')).toBeNull();
      expect(root.querySelector('[data-value="restore-agent:loose"]')).not.toBeNull();
      root.querySelector<HTMLElement>('[data-value="restore-agent:loose"]')!.click();
      await frame();
      expect(root.querySelector('[data-value="agent:loose"]')).not.toBeNull();
      expect(root.querySelector('[data-value="restore-agent:loose"]')).toBeNull();
    } finally {
      unmount();
    }
  });

  it("switches hidden workers with the authenticated profile and ignores unconfigured teams", async () => {
    const { root, gateway, unmount } = await mountMenu({ teams: undefined });
    try {
      setViewerAgentHidden(gateway.gateway, "loose", true);
      setViewerTeamHidden(gateway.gateway, "missing", true, undefined);
      await frame();
      expect(root.querySelector('[data-value="agent:loose"]')).toBeNull();
      expect(root.querySelector('[data-value="restore-team:missing"]')).toBeNull();
      expect(root.querySelector('[data-value="restore-agent:loose"]')).not.toBeNull();

      gateway.setProfile("profile-sam");
      await frame();
      expect(root.querySelector('[data-value="agent:loose"]')).not.toBeNull();
      expect(root.querySelector('[data-value="restore-agent:loose"]')).toBeNull();

      gateway.setProfile("profile-ada");
      await frame();
      expect(root.querySelector('[data-value="agent:loose"]')).toBeNull();
      expect(root.querySelector('[data-value="restore-agent:loose"]')).not.toBeNull();

      gateway.setProfile(null);
      await frame();
      expect(root.querySelector('[data-value="agent:loose"]')).not.toBeNull();
      expect(root.querySelector('button[aria-label="Hide Loose from pickers"]')).toBeNull();
      expect(loadViewerAgentVisibility("ws://gateway.test", "profile-ada")).toEqual({
        hiddenTeamIds: ["missing"],
        hiddenAgentIds: ["loose"],
      });
    } finally {
      unmount();
      vi.restoreAllMocks();
    }
  });
});
