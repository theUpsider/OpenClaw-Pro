import type { JSX } from "@solidjs/web";
import { createMemo, For, mapArray, merge } from "solid-js";
import type { AgentIdentityResult, GatewayAgentRow } from "../api/types.ts";
import type { NavigationRouteId } from "../app-navigation.ts";
import { pathForAgentPanel } from "../app-route-paths.ts";
import type { ApplicationNavigationOptions } from "../app/context.ts";
import { normalizeAgentLabel, resolveAgentTextAvatar } from "../lib/agents/display.ts";
import {
  buildAgentTeamTree,
  teamExpansionKey,
  UNGROUPED_TEAM_KEY,
  type AgentTeamSummary,
  type AgentTeamNode,
} from "../lib/agents/teams.ts";
import {
  EMPTY_VIEWER_AGENT_VISIBILITY,
  filterViewerVisibleAgents,
  hiddenAgentEntries,
  hiddenTeamEntries,
  type ViewerVisibilitySnapshot,
} from "../lib/agents/viewer-visibility.ts";
import { resolveAgentAvatarUrl } from "../lib/avatar.ts";
import { t } from "../lib/reactive/i18n.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import { SidebarDropdown } from "./app-sidebar-dropdown.tsx";
import { COMMAND_VALUE_PREFIX } from "./sidebar-identity-menu-links.tsx";
import { renderListAvatar } from "./sidebar-list-avatar.tsx";
import { Icon, sessionIcon } from "./solid/icon.tsx";
import { AgentIdentityAvatar } from "./solid/identity-avatar.tsx";
import { focusMenuRow } from "./solid/menu-form-controls.ts";
import { MenuHeading } from "./solid/menu-heading.tsx";
import {
  createMenuControls,
  type MenuControls,
  type MenuEntry,
  type MenuHandle,
  type MenuItem,
} from "./solid/menu.tsx";

const AGENT_VALUE_PREFIX = "agent:";
const TEAM_TOGGLE_PREFIX = "team-toggle:";
const RESTORE_TEAM_PREFIX = "restore-team:";
const RESTORE_AGENT_PREFIX = "restore-agent:";
const SHOW_ALL_HIDDEN_ID = "show-all-hidden";
const COLLAPSE_ALL_TEAMS_ID = "team-collapse-all";

type SidebarAgentMenuSwitcherParams = {
  activeId: string;
  allAgentsScope: boolean;
  openMode: "hover" | "click";
  agents: readonly GatewayAgentRow[];
  pendingAgent?: GatewayAgentRow;
  recentlyCreatedAgentId?: string;
  identities: ReadonlyMap<string, AgentIdentityResult>;
  resolveAvatarUrl: (url: string) => string | null;
  avatarErrorHandler: (url: string) => () => void;
  agentUnreadCount: (agentId: string) => number;
  teams?: readonly AgentTeamSummary[];
  expandedTeamIds?: readonly string[];
  viewerVisibility?: () => ViewerVisibilitySnapshot;
  onToggleTeam?: (key: string) => void;
  onCollapseAllTeams?: () => void;
  onSetViewerAgentHidden?: (agentId: string, hidden: boolean) => void;
  onSetViewerTeamHidden?: (teamId: string, hidden: boolean) => void;
  onShowAllViewerHidden?: () => void;
  onAgentShare?: (agentId: string) => void;
  onAgentSettings: (agentId: string) => void;
};

function viewerVisibilityState(
  params: Pick<SidebarAgentMenuSwitcherParams, "viewerVisibility">,
): ViewerVisibilitySnapshot {
  return (
    params.viewerVisibility?.() ?? {
      visibility: EMPTY_VIEWER_AGENT_VISIBILITY,
      canManage: false,
    }
  );
}

function renderAgentAvatar(
  readAgent: () => GatewayAgentRow,
  params: SidebarAgentMenuSwitcherParams,
) {
  const identity = createMemo(
    () => params.identities.get(normalizeAgentId(readAgent().id)) ?? null,
  );
  const avatarUrl = createMemo(() => resolveAgentAvatarUrl(readAgent(), identity()));
  return (
    <AgentIdentityAvatar
      agent={{
        get id() {
          return readAgent().id;
        },
        get avatar() {
          const url = avatarUrl();
          return url ? params.resolveAvatarUrl(url) : null;
        },
        get textAvatar() {
          return resolveAgentTextAvatar(readAgent(), identity());
        },
      }}
      class="agent-select__avatar"
      onImageError={() => {
        const url = avatarUrl();
        if (url) {
          params.avatarErrorHandler(url)();
        }
      }}
    />
  );
}

function renderAgentGroupAvatar(
  agents: () => readonly GatewayAgentRow[],
  params: SidebarAgentMenuSwitcherParams,
) {
  const visibleAgents = createMemo(() => agents().slice(0, agents().length > 4 ? 3 : 4));
  return (
    <span
      class={[
        "sidebar-agent-menu__agent-avatar sidebar-agent-menu__avatar-group",
        {
          "sidebar-agent-menu__avatar-group--pair": agents().length === 2,
          "sidebar-agent-menu__avatar-group--triple": agents().length === 3,
        },
      ]}
      aria-hidden="true"
    >
      <For each={visibleAgents()} keyed={(agent) => agent.id}>
        {(agent) => (
          <span class="sidebar-agent-menu__group-item">{renderAgentAvatar(agent, params)}</span>
        )}
      </For>
      {agents().length > 4 ? (
        <span class="sidebar-agent-menu__group-item sidebar-agent-menu__group-count">
          {agents().length - visibleAgents().length}+
        </span>
      ) : undefined}
    </span>
  );
}

function agentRowAction(
  controls: MenuControls | undefined,
  icon: "share" | "settings" | "eyeOff",
  label: () => string,
  onSelect: () => void,
) {
  return (
    <button
      ref={controls?.ref()}
      type="button"
      class={`sidebar-agent-menu__action sidebar-agent-menu__${icon}`}
      aria-label={label()}
      tabindex="-1"
      data-form-control
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onSelect();
      }}
    >
      {sessionIcon(icon, 16)}
    </button>
  );
}

function renderAgentRow(
  readAgent: () => GatewayAgentRow,
  params: SidebarAgentMenuSwitcherParams,
  readAutofocus: () => boolean,
  controls?: MenuControls,
  row?: () => number,
) {
  const agentId = createMemo(() => normalizeAgentId(readAgent().id));
  const pending = createMemo(() => params.pendingAgent?.id === agentId());
  const identity = createMemo(() => params.identities.get(agentId()) ?? null);
  const label = createMemo(() => normalizeAgentLabel(readAgent(), identity()));
  const active = createMemo(() => agentId() === params.activeId && !params.allAgentsScope);
  const unread = createMemo(() =>
    agentId() === params.activeId ? 0 : params.agentUnreadCount(agentId()),
  );
  return {
    as: "div",
    get disabled() {
      return pending();
    },
    id: `${AGENT_VALUE_PREFIX}${encodeURIComponent(agentId())}`,
    get label() {
      return [label(), unread() > 0 ? t("sessionsView.unread") : null].filter(Boolean).join(" ");
    },
    get class() {
      return [
        "sidebar-customize-menu__item sidebar-agent-menu__agent-switch agent-select__option",
        { "sidebar-agent-menu__agent-switch--active": active() },
      ];
    },
    get attributes() {
      return {
        "aria-current": active() ? ("true" as const) : undefined,
        "aria-disabled": pending() ? ("true" as const) : undefined,
        "data-initial-focus": readAutofocus() ? "" : undefined,
      };
    },
    content: (
      <span class="sidebar-agent-menu__agent-row">
        {renderListAvatar(
          "sidebar-agent-menu__agent-avatar",
          () => renderAgentAvatar(readAgent, params),
          row,
        )}
        <span class="agent-select__option-copy">
          <span class="agent-select__option-heading">
            <span class="agent-select__option-label">{label()}</span>
          </span>
        </span>
        <span class="sidebar-agent-menu__agent-status">
          {unread() > 0 ? (
            <span class="session-unread-dot" role="img" aria-label={t("sessionsView.unread")} />
          ) : undefined}
          {pending() ? (
            <span role="status" aria-label={t("agentChip.creatingAgent")}>
              <span class="btn__spinner" aria-hidden="true" />
            </span>
          ) : (
            <>
              {params.onAgentShare
                ? agentRowAction(
                    controls,
                    "share",
                    () => t("agentChip.namedShare", { name: label() }),
                    () => params.onAgentShare?.(agentId()),
                  )
                : undefined}
              {viewerVisibilityState(params).canManage && params.onSetViewerAgentHidden
                ? agentRowAction(
                    controls,
                    "eyeOff",
                    () => t("agentChip.hideNamed", { name: label() }),
                    () => params.onSetViewerAgentHidden?.(agentId(), true),
                  )
                : undefined}
              {agentRowAction(
                controls,
                "settings",
                () => t("agentChip.namedSettings", { name: label() }),
                () => params.onAgentSettings(agentId()),
              )}
            </>
          )}
        </span>
      </span>
    ),
  } satisfies MenuItem;
}

function renderSidebarAgentMenuSwitcher(
  params: SidebarAgentMenuSwitcherParams,
  controls?: MenuControls,
): () => MenuEntry[] {
  const visibility = () => viewerVisibilityState(params).visibility;
  const rosterAgents = createMemo(() => {
    const pending = params.pendingAgent;
    const roster = pending
      ? [pending, ...params.agents.filter((agent) => normalizeAgentId(agent.id) !== pending.id)]
      : [...params.agents];
    const firstId = pending?.id ?? params.recentlyCreatedAgentId;
    return roster.toSorted((a, b) => Number(b.id === firstId) - Number(a.id === firstId));
  });
  const agents = createMemo(() =>
    filterViewerVisibleAgents(rosterAgents(), params.teams, visibility()),
  );
  const autofocusAll = createMemo(
    () => params.openMode === "click" && params.allAgentsScope && agents().length > 1,
  );
  const autofocusAgent = createMemo(() =>
    params.openMode === "click" && !autofocusAll()
      ? (agents().find((agent) => normalizeAgentId(agent.id) === params.activeId) ?? agents()[0])
      : undefined,
  );
  const expanded = createMemo(() => new Set(params.expandedTeamIds ?? []));
  const teamTree = createMemo(() => buildAgentTeamTree(params.teams, agents()));
  const teamHeader = (key: string, label: string, icon?: string, teamId?: string): MenuItem => {
    const isExpanded = () => expanded().has(key);
    const hideTeam = () =>
      Boolean(teamId && viewerVisibilityState(params).canManage && params.onSetViewerTeamHidden);
    return {
      id: `${TEAM_TOGGLE_PREFIX}${encodeURIComponent(key)}`,
      label,
      closeOnSelect: false,
      class: ["sidebar-customize-menu__item", "sidebar-agent-menu__team"],
      attributes: {
        "aria-expanded": isExpanded() ? "true" : "false",
        "data-team-key": key,
      },
      content: (
        <span class="sidebar-agent-menu__team-row">
          <span class="sidebar-agent-menu__team-chevron" aria-hidden="true">
            <Icon name={isExpanded() ? "chevronDown" : "chevronRight"} />
          </span>
          <span class="sidebar-agent-menu__team-label">
            {icon ? (
              <span class="sidebar-agent-menu__team-icon" aria-hidden="true">
                {icon}
              </span>
            ) : undefined}
            {label}
          </span>
        </span>
      ),
      details: hideTeam() ? (
        <button
          ref={controls?.ref()}
          type="button"
          class="sidebar-agent-menu__action"
          style={{ opacity: 1 }}
          aria-label={t("agentChip.hideNamed", { name: label })}
          title={t("agentChip.hideNamed", { name: label })}
          tabindex="-1"
          data-form-control
          data-hide-team={teamId}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (teamId) {
              params.onSetViewerTeamHidden?.(teamId, true);
            }
          }}
        >
          <Icon name="eyeOff" />
        </button>
      ) : undefined,
    };
  };
  const teamRows = (node: AgentTeamNode<GatewayAgentRow>): MenuEntry[] => {
    const key = teamExpansionKey(node.team.id);
    const entries: MenuEntry[] = [teamHeader(key, node.team.label, node.team.icon, node.team.id)];
    if (expanded().has(key)) {
      for (const child of node.children) {
        entries.push(...teamRows(child));
      }
      for (const agent of node.agents) {
        entries.push(
          renderAgentRow(
            () => agent,
            params,
            () => agent.id === autofocusAgent()?.id,
            controls,
          ),
        );
      }
    }
    return entries;
  };
  const allAgents: MenuItem = {
    id: "scope:all",
    get label() {
      return t("agentChip.showAll");
    },
    get class() {
      return [
        "sidebar-customize-menu__item sidebar-agent-menu__agent-switch",
        { "sidebar-agent-menu__agent-switch--active": params.allAgentsScope },
      ];
    },
    get attributes(): MenuItem["attributes"] {
      return {
        "aria-current": params.allAgentsScope ? "true" : undefined,
        "data-initial-focus": autofocusAll() ? "" : undefined,
      };
    },
    content: (
      <span class="sidebar-agent-menu__agent-row">
        {renderAgentGroupAvatar(agents, params)}
        <span class="agent-select__option-copy">
          <span class="agent-select__option-label">{t("agentChip.showAll")}</span>
        </span>
      </span>
    ),
  };
  const rows = mapArray(
    () => (params.teams?.length ? [] : agents()),
    (agent, row) =>
      renderAgentRow(agent, params, () => agent() === autofocusAgent(), controls, row),
    { keyed: (agent) => agent.id },
  );
  return () => {
    const hiddenTeams = hiddenTeamEntries(params.teams, rosterAgents(), visibility());
    const hiddenAgents = hiddenAgentEntries(rosterAgents(), params.teams, visibility());
    const hiddenItems: MenuEntry[] = [];
    if (hiddenTeams.length > 0 || hiddenAgents.length > 0) {
      hiddenItems.push({
        kind: "content",
        id: "hidden-title",
        content: <MenuHeading label={t("agentChip.hiddenFromPickers")} />,
      });
      for (const team of hiddenTeams) {
        hiddenItems.push({
          id: `${RESTORE_TEAM_PREFIX}${encodeURIComponent(team.id)}`,
          label: t("agentChip.showNamed", { name: team.label }),
          icon: <Icon name="eye" />,
          closeOnSelect: false,
          class: "sidebar-customize-menu__item",
        });
      }
      for (const agent of hiddenAgents) {
        const label = normalizeAgentLabel(agent, params.identities.get(normalizeAgentId(agent.id)));
        hiddenItems.push({
          id: `${RESTORE_AGENT_PREFIX}${encodeURIComponent(agent.id)}`,
          label: t("agentChip.showNamed", { name: label }),
          icon: <Icon name="eye" />,
          closeOnSelect: false,
          class: "sidebar-customize-menu__item",
        });
      }
      if (hiddenTeams.length + hiddenAgents.length > 1) {
        hiddenItems.push({
          id: SHOW_ALL_HIDDEN_ID,
          label: t("agentChip.showAllHidden"),
          icon: <Icon name="eye" />,
          closeOnSelect: false,
          class: "sidebar-customize-menu__item",
        });
      }
    }
    if (!params.teams || params.teams.length === 0) {
      return [...(agents().length > 1 ? [allAgents] : []), ...rows(), ...hiddenItems];
    }
    const tree = teamTree();
    const grouped: MenuEntry[] = [];
    for (const root of tree.roots) {
      grouped.push(...teamRows(root));
    }
    if (tree.ungrouped.length > 0) {
      grouped.push(teamHeader(UNGROUPED_TEAM_KEY, t("agentChip.ungrouped")));
      if (expanded().has(UNGROUPED_TEAM_KEY)) {
        for (const agent of tree.ungrouped) {
          grouped.push(
            renderAgentRow(
              () => agent,
              params,
              () => agent.id === autofocusAgent()?.id,
              controls,
            ),
          );
        }
      }
    }
    return [...(agents().length > 1 ? [allAgents] : []), ...grouped, ...hiddenItems];
  };
}

export function renderSidebarAgentMenu(
  params: Omit<
    SidebarAgentMenuSwitcherParams,
    "allAgentsScope" | "onAgentShare" | "onAgentSettings"
  > & {
    position: { x: number; top: number; placement?: "right-start" };
    anchor?: HTMLElement;
    basePath: string;
    rosterMode: boolean;
    creationDisabledReason: string | null;
    onShowAllAgents: () => void;
    onCreateAgent: () => void;
    onPointerEnter: () => void;
    onPointerLeave: () => void;
    onAfterShow: () => void;
    onSwitchAgent: (agentId: string) => void;
    onShareAgent?: (agentId: string) => void;
    onClose: (restoreFocus?: boolean) => void;
    onNavigate: (routeId: NavigationRouteId, options?: ApplicationNavigationOptions) => void;
    ref?: (handle: MenuHandle) => void;
  },
): JSX.Element {
  const controls = createMenuControls();
  let handle: MenuHandle | undefined;
  const changeVisibility = (change: () => void, target?: string) => {
    const menu = handle;
    const active = document.activeElement;
    const hadFocus = active && menu?.overlay.surface.contains(active);
    change();
    if (!menu || !hadFocus) {
      return;
    }
    // The activated control is removed. Don't steal focus if the user moved on.
    requestAnimationFrame(() => {
      const current = document.activeElement;
      if (
        !menu.overlay.open ||
        !menu.overlay.surface.isConnected ||
        (current !== document.body && current !== active && current !== menu.overlay.surface)
      ) {
        return;
      }
      const row =
        (target ? menu.itemElement(target) : undefined) ??
        menu
          .itemElements()
          .find(
            (item) =>
              item.dataset.value?.startsWith(RESTORE_TEAM_PREFIX) ||
              item.dataset.value?.startsWith(RESTORE_AGENT_PREFIX),
          );
      if (row) {
        focusMenuRow(row);
      } else {
        menu.focusFirst();
      }
    });
  };
  const visibleAgents = createMemo(() => {
    const pending = params.pendingAgent;
    const roster = pending
      ? [pending, ...params.agents.filter((agent) => agent.id !== pending.id)]
      : [...params.agents];
    return filterViewerVisibleAgents(
      roster,
      params.teams,
      viewerVisibilityState(params).visibility,
    );
  });
  const hasMultipleAgents = () => visibleAgents().length > 1;
  const menuLabel = createMemo(() =>
    t(params.rosterMode ? "agentChip.workspaceMenuLabel" : "agentChip.menuLabel"),
  );
  const agentsTitle = <MenuHeading label={t("agentChip.agents")} />;
  const hasTeams = () => (params.teams?.length ?? 0) > 0 && visibleAgents().length > 0;
  const collapseAllItem: MenuItem = {
    id: COLLAPSE_ALL_TEAMS_ID,
    label: t("agentChip.collapseAll"),
    closeOnSelect: false,
    class: ["sidebar-customize-menu__item", "sidebar-agent-menu__collapse-all"],
    content: (
      <span class="sidebar-agent-menu__agent-row">
        <span class="sidebar-agent-menu__create-icon" aria-hidden="true">
          <Icon name="foldVertical" />
        </span>
        <span class="agent-select__option-copy">
          <span class="agent-select__option-label">{t("agentChip.collapseAll")}</span>
        </span>
      </span>
    ),
  };
  const createAgentItem: MenuItem = {
    id: `${COMMAND_VALUE_PREFIX}new-agent`,
    get label() {
      return t("agentChip.createAgent");
    },
    class: "sidebar-customize-menu__item sidebar-agent-menu__create",
    get disabled() {
      return Boolean(params.creationDisabledReason || params.pendingAgent);
    },
    get focusableWhenDisabled() {
      return Boolean(params.creationDisabledReason && !params.pendingAgent);
    },
    get attributes() {
      return {
        "aria-description": params.creationDisabledReason ?? undefined,
        title: params.creationDisabledReason ?? undefined,
      };
    },
    closeOnSelect: false,
    content: (
      <span class="sidebar-agent-menu__agent-row">
        <span class="sidebar-agent-menu__create-icon" aria-hidden="true">
          <Icon name="circlePlus" />
        </span>
        <span class="agent-select__option-copy">
          <span
            class="agent-select__option-label"
            role={params.pendingAgent ? "status" : undefined}
          >
            {t(params.pendingAgent ? "agentChip.creatingAgent" : "agentChip.createAgent")}
          </span>
        </span>
      </span>
    ),
  };
  const switcherItems = renderSidebarAgentMenuSwitcher(
    merge(params, {
      get allAgentsScope() {
        return params.rosterMode && hasMultipleAgents();
      },
      get onSetViewerAgentHidden() {
        const set = params.onSetViewerAgentHidden;
        return (
          set &&
          ((id: string, hidden: boolean) =>
            changeVisibility(() => set(id, hidden), RESTORE_AGENT_PREFIX + encodeURIComponent(id)))
        );
      },
      get onSetViewerTeamHidden() {
        const set = params.onSetViewerTeamHidden;
        return (
          set &&
          ((id: string, hidden: boolean) =>
            changeVisibility(() => set(id, hidden), RESTORE_TEAM_PREFIX + encodeURIComponent(id)))
        );
      },
      get onAgentShare() {
        const share = params.onShareAgent;
        return (
          share &&
          ((agentId: string) => {
            params.onClose(false);
            share(agentId);
          })
        );
      },
      onAgentSettings: (agentId: string) => {
        params.onClose(false);
        params.onNavigate("agents", {
          pathname: pathForAgentPanel(agentId, null, params.basePath),
        });
      },
    }),
    controls,
  );
  const items = createMemo<MenuEntry[]>(() => [
    ...(params.agents.length > 0
      ? [
          {
            kind: "content" as const,
            id: "agents-title",
            content: agentsTitle,
          },
        ]
      : []),
    ...(hasTeams() ? [collapseAllItem] : []),
    createAgentItem,
    {
      kind: "group",
      id: "agents",
      class: "sidebar-agent-menu__agent-list",
      items: switcherItems(),
    },
  ]);

  return (
    <SidebarDropdown
      controls={controls}
      class="sidebar-customize-menu sidebar-agent-menu"
      position={params.position}
      anchor={params.anchor}
      label={menuLabel()}
      focusOnOpen={params.openMode !== "hover"}
      ref={(value) => {
        handle = value;
        params.ref?.(value);
      }}
      items={items()}
      onPointerEnter={params.onPointerEnter}
      onPointerLeave={params.onPointerLeave}
      onAfterShow={params.onAfterShow}
      onClose={params.onClose}
      onSelect={(value) => {
        if (value === `${COMMAND_VALUE_PREFIX}new-agent`) {
          params.onCreateAgent();
          return;
        }
        if (value === COLLAPSE_ALL_TEAMS_ID) {
          params.onCollapseAllTeams?.();
          return;
        }
        if (value.startsWith(RESTORE_TEAM_PREFIX)) {
          const id = decodeURIComponent(value.slice(RESTORE_TEAM_PREFIX.length));
          changeVisibility(
            () => params.onSetViewerTeamHidden?.(id, false),
            TEAM_TOGGLE_PREFIX + encodeURIComponent(teamExpansionKey(id)),
          );
          return;
        }
        if (value.startsWith(RESTORE_AGENT_PREFIX)) {
          const id = decodeURIComponent(value.slice(RESTORE_AGENT_PREFIX.length));
          changeVisibility(
            () => params.onSetViewerAgentHidden?.(id, false),
            AGENT_VALUE_PREFIX + encodeURIComponent(id),
          );
          return;
        }
        if (value === SHOW_ALL_HIDDEN_ID) {
          changeVisibility(() => params.onShowAllViewerHidden?.());
          return;
        }
        if (value.startsWith(TEAM_TOGGLE_PREFIX)) {
          params.onToggleTeam?.(decodeURIComponent(value.slice(TEAM_TOGGLE_PREFIX.length)));
          return;
        }
        params.onClose(value === "scope:all" && params.rosterMode);
        if (value.startsWith(AGENT_VALUE_PREFIX)) {
          params.onSwitchAgent(decodeURIComponent(value.slice(AGENT_VALUE_PREFIX.length)));
          return;
        }
        if (value === "scope:all") {
          params.onShowAllAgents();
        }
      }}
    />
  );
}
