import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import { isSessionRouteId, pathForAgentPanel } from "../app-route-paths.ts";
import { togglePinnedAgent } from "../app/bootstrap-navigation-preferences.ts";
import { patchSettings } from "../app/settings.ts";
import { registerAgentsHomeEnglish } from "../i18n/locales/en-agents-home.ts";
import { canDeleteAgent, deleteAgent } from "../lib/agents/delete-agent.ts";
import { filterPickerAgentCards, normalizeAgentLabel } from "../lib/agents/display.ts";
import {
  buildAgentTeamTree,
  teamExpansionKey,
  toggleExpandedTeam,
  UNGROUPED_TEAM_KEY,
  type AgentTeamNode,
} from "../lib/agents/teams.ts";
import {
  clearViewerHidden,
  createViewerAgentVisibility,
  filterViewerVisibleAgents,
  hiddenAgentEntries,
  hiddenTeamEntries,
  setViewerAgentHidden,
  setViewerTeamHidden,
} from "../lib/agents/viewer-visibility.ts";
import { handleContextMenuEvent } from "../lib/keyboard-shortcuts.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { createParkedProjection } from "../lib/reactive/parked-projection.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { projectTheme } from "../lib/reactive/theme.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { templateCreatorAction } from "../pages/templates/creator-owner.ts";
import { canCreateTemplateDraft } from "../pages/templates/draft-navigation.ts";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import { renderSessionListFrame } from "./app-sidebar-session-list-render.tsx";
import type { SidebarVisibleSections } from "./app-sidebar-session-projection.ts";
import type { SessionListHost } from "./app-sidebar-session-render-types.ts";
import { renderSessionSection as SessionSection } from "./app-sidebar-session-section-render.tsx";
import "../styles/sidebar-pinned-agents.css";
import { renderListAvatar } from "./sidebar-list-avatar.tsx";
import { createSidebarRosterWindow } from "./sidebar-roster-window.tsx";
import { Icon, sessionIcon } from "./solid/icon.tsx";
import { AgentIdentityAvatar } from "./solid/identity-avatar.tsx";
import { pointMenuTriggerAttributes } from "./solid/menu-trigger.tsx";
import { Menu, type MenuEntry } from "./solid/menu.tsx";
import {
  SessionGlyph,
  TeamSessionSlots,
  sessionRunVisibility,
  type TeamSessionSlotsProps,
} from "./solid/session-presentation.tsx";
import "../styles/sidebar-agent-roster.css";

registerEnglishCatalog(registerAgentsHomeEnglish);
type RosterHost = AppSidebarRenderHost & SessionListHost;
type AgentMenuCard = { id: string; name: string };
type AgentContextMenu = { id: string; x: number; y: number; anchor: HTMLElement | null };

function cachedRosterCards(host: RosterHost) {
  return host.sidebarSnapshot?.cards.map((card) => ({
    ...card,
    avatar: card.avatar ?? null,
    textAvatar: card.textAvatar ?? null,
    team: card.team,
    activeNow: false,
    lastActiveAt: 0,
    preview: undefined as string | undefined,
    assistantPreview: undefined as string | undefined,
    target: sessionNavigationTarget({
      face: "chat",
      sessionKey: card.mainKey,
      fallbackAgentId: card.id,
      basePath: host.basePath,
    }),
  }));
}

export function SidebarAgentRoster(props: {
  host: RosterHost;
  active: boolean;
  sections: SidebarVisibleSections["sections"];
}) {
  const context = useApplication();
  const hostProjection = createMemo(() => projectOwner(props.host, (host) => host));
  const presented = () => props.active;
  const host = createParkedProjection(() => hostProjection().read(), presented);
  const agents = projectOwner(context.agents, (owner) => owner);
  const themeSource = createMemo(() => projectTheme(context.theme).preferences);
  const viewerVisibility = createViewerAgentVisibility(() => context.gateway);
  const expandedTeamIds = () => themeSource()?.read().sidebarExpandedTeamIds ?? [];
  const rosterAgents = createMemo(() => agents.read().state.agentsList?.agents);
  const teams = () => agents.read().state.agentsList?.teams;
  const hasTeams = () => (teams()?.length ?? 0) > 0;
  const toggleTeam = (key: string) =>
    patchSettings({
      sidebarExpandedTeamIds: toggleExpandedTeam(expandedTeamIds(), key),
    });
  const collapseAllTeams = () => {
    if (expandedTeamIds().length > 0) {
      patchSettings({ sidebarExpandedTeamIds: [] });
    }
  };
  const isDeleting = (id: string) => agents.read().isDeleting(id);
  const snapshot = createParkedProjection(() => host().sessionData.rosterSnapshot, presented);
  const cached = createMemo(() => cachedRosterCards(host()));
  const cards = createParkedProjection(() => {
    const initial =
      cached() ??
      (snapshot()?.cards ?? []).map((card) =>
        Object.assign({}, card, {
          target: sessionNavigationTarget({
            context,
            face: "chat",
            sessionKey: card.mainKey,
            agentId: card.id,
          }),
        }),
      );
    return filterViewerVisibleAgents(
      filterPickerAgentCards(initial, rosterAgents()),
      teams(),
      viewerVisibility().visibility,
    );
  }, presented);
  const teamTree = createMemo(() => buildAgentTeamTree(teams(), cards()));
  const showTeams = () =>
    hasTeams() && (teamTree().roots.length > 0 || teamTree().ungrouped.length > 0);
  const viewerHiddenTeams = createMemo(() =>
    hiddenTeamEntries(teams(), rosterAgents() ?? [], viewerVisibility().visibility),
  );
  const viewerHiddenAgents = createMemo(() =>
    hiddenAgentEntries(rosterAgents() ?? [], teams(), viewerVisibility().visibility),
  );
  let rosterRoot: HTMLDivElement | undefined;
  const changeVisibility = (change: () => void, target?: { agent?: string; team?: string }) => {
    const root = rosterRoot;
    const active = document.activeElement;
    change();
    if (!root) {
      return;
    }
    requestAnimationFrame(() => {
      if (
        !root.isConnected ||
        (document.activeElement !== document.body && document.activeElement !== active)
      ) {
        return;
      }
      const restore = Array.from(
        root.querySelectorAll<HTMLButtonElement>("[data-restore-team], [data-restore-agent]"),
      );
      const visible = Array.from(
        root.querySelectorAll<HTMLElement>("button[data-team-key], a[data-agent-id]"),
      );
      const next =
        restore.find((row) => target?.agent && row.dataset.restoreAgent === target.agent) ??
        restore[0] ??
        visible.find(
          (row) =>
            (target?.team && row.dataset.teamKey === teamExpansionKey(target.team)) ||
            (target?.agent && row.dataset.agentId === target.agent),
        ) ??
        visible[0];
      next?.focus();
    });
  };
  const restoreHiddenTeam = (teamId: string) => {
    changeVisibility(() => setViewerTeamHidden(context.gateway, teamId, false, teams()), {
      team: teamId,
    });
  };
  const restoreHiddenAgent = (agentId: string) => {
    changeVisibility(() => setViewerAgentHidden(context.gateway, agentId, false), {
      agent: agentId,
    });
  };
  const showAllHidden = () => {
    changeVisibility(() => clearViewerHidden(context.gateway));
  };
  const agentLinks = new Map<string, HTMLAnchorElement>();
  let focusAfterPin: string | undefined;
  const createAgentLinkRef = (card: () => { id: string }) => {
    let link: HTMLAnchorElement | undefined;
    onSettled(() => {
      const id = card().id;
      if (link) {
        agentLinks.set(id, link);
        if (focusAfterPin === id) {
          focusAfterPin = undefined;
          link.focus();
        }
      }
      return () => {
        if (agentLinks.get(id) === link) {
          agentLinks.delete(id);
        }
      };
    });
    return (element: HTMLAnchorElement) => {
      link = element;
    };
  };
  const parkedSections = createParkedProjection(() => props.sections, presented);
  const sectionsById = createMemo(
    () =>
      new Map(
        parkedSections()
          .filter((section) => section.totalRowCount > 0)
          .map((section) => [section.id, section]),
      ),
  );
  const sessionSection = (agentId: string) => sectionsById().get(`agent:${agentId}:recent`);
  const navigation = createMemo(() => projectOwner(context.navigation, (owner) => owner.snapshot));
  const pinnedIds = createParkedProjection(
    () => new Set(navigation().read().pinnedAgentIds),
    presented,
  );
  const pinnedCards = createMemo(() => cards().filter((card) => pinnedIds().has(card.id)));
  // Groups have variable heights; only fixed-height links belong in the agent window.
  const sessionCards = createMemo(() => cards().filter((card) => sessionSection(card.id)));
  const emptyCards = createMemo(() =>
    cards().filter((card) => !pinnedIds().has(card.id) && !sessionSection(card.id)),
  );
  const rosterWindow = createSidebarRosterWindow(
    emptyCards,
    () =>
      cards().find(
        (card) =>
          isSessionRouteId(host().activeRouteId) &&
          areUiSessionKeysEquivalent(
            host().getRouteSessionKey(),
            host().selectedAgentMainSessionKey(card.id),
          ),
      )?.id,
  );
  const agentMenuItems = (card: AgentMenuCard): MenuEntry[] => {
    const pinned = pinnedIds().has(card.id);
    const deleting = isDeleting(card.id);
    return [
      {
        id: "pin",
        label: t(pinned ? "nav.unpin" : "nav.pin"),
        class: ["sidebar-customize-menu__item", { "sidebar-agent-roster__pin--pinned": pinned }],
        icon: <Icon name="pin" />,
      },
      {
        id: "sessions",
        label: t("agentsHome.viewSessions"),
        class: "sidebar-customize-menu__item",
        icon: <Icon name="listTree" />,
      },
      ...(viewerVisibility().canManage
        ? [
            {
              id: "hide-agent",
              label: t("agentChip.hideNamed", { name: card.name }),
              class: "sidebar-customize-menu__item",
              icon: <Icon name="eyeOff" />,
            },
          ]
        : []),
      ...(canCreateTemplateDraft(context)
        ? [
            {
              id: "create-template",
              label: t("templatesDraft.title"),
              class: "sidebar-customize-menu__item",
              icon: <Icon name="share" />,
            },
          ]
        : []),
      {
        id: "settings",
        label: t("nav.settings"),
        class: "sidebar-customize-menu__item",
        icon: <Icon name="settings" />,
      },
      {
        id: "delete",
        label: t("common.delete"),
        class: "sidebar-customize-menu__item",
        icon: deleting ? <span class="btn__spinner" aria-hidden="true" /> : <Icon name="trash" />,
        variant: "danger" as const,
        disabled: deleting || !canDeleteAgent(context, card.id),
        attributes: { "aria-busy": deleting ? "true" : undefined },
      },
    ];
  };
  const selectAgentMenuItem = (itemId: string, card: AgentMenuCard) => {
    switch (itemId) {
      case "pin":
        focusAfterPin = card.id;
        rosterWindow.focus(card.id);
        togglePinnedAgent(context.navigation, card.id);
        break;
      case "sessions":
        context.agentSelection.setScope(card.id);
        host().onNavigate?.("sessions");
        break;
      case "hide-agent":
        changeVisibility(() => setViewerAgentHidden(context.gateway, card.id, true), {
          agent: card.id,
        });
        break;
      case "create-template":
        templateCreatorAction(context, card.id)?.();
        break;
      case "settings":
        context.navigate("agents", {
          pathname: pathForAgentPanel(card.id, null, context.basePath),
        });
        break;
      case "delete":
        void deleteAgent(context, card);
        break;
    }
  };
  const [contextMenu, setContextMenu] = createSignal<AgentContextMenu | null>(null);
  const openContextMenu = (id: string, event: MouseEvent | KeyboardEvent) =>
    handleContextMenuEvent(event, agentLinks.get(id) ?? null, (anchor, x, y) => {
      host().dismissTransientMenus();
      setContextMenu({ id, x, y, anchor });
    });
  const agentMenu = (card: () => AgentMenuCard, point?: AgentContextMenu) => {
    // The lazy menu only needs its actions when it opens.
    const items = () => agentMenuItems(card());
    const contextId = point && `sidebar-agent-roster-context-${createUniqueId()}`;
    const opening = point
      ? { open: true, triggerAttributes: pointMenuTriggerAttributes(point) }
      : {
          lazy: true,
          triggerClass: "sidebar-agent-roster__action",
          trigger: sessionIcon("moreHorizontal", 14),
        };
    return (
      <Menu
        {...opening}
        id={contextId || `sidebar-agent-roster-${card().id}`}
        class="sidebar-customize-menu sidebar-agent-roster__menu"
        placement={point ? "bottom-start" : "bottom-end"}
        label={t("agentsHome.agentOptions", { agent: card().name })}
        ref={({ overlay }) => {
          overlay.surface.dataset.chatAutotypeExempt = "";
          if (point) {
            if (point.anchor) {
              overlay.setReturnTarget(point.anchor);
            }
            overlay.request(true, "first");
          }
        }}
        onBeforeShow={() => {
          if (!point) {
            host().dismissTransientMenus();
          }
        }}
        onOpenChange={(open) => {
          if (point && !open) {
            setContextMenu((current) => (current === point ? null : current));
          }
        }}
        onSelect={(item) => selectAgentMenuItem(item.id, card())}
        items={items()}
      />
    );
  };
  const error = () =>
    host().sessionData.rosterLoadFailed || snapshot()?.error || snapshot()?.subscriptionError;
  const countNodeAgents = (node: AgentTeamNode<ReturnType<typeof cards>[number]>): number =>
    node.agents.length + node.children.reduce((total, child) => total + countNodeAgents(child), 0);
  const TeamBlock = (teamProps: { node: AgentTeamNode<ReturnType<typeof cards>[number]> }) => {
    const key = () => teamExpansionKey(teamProps.node.team.id);
    const open = () => expandedTeamIds().includes(key());
    return (
      <section
        class="sidebar-agent-roster__team"
        data-team-id={teamProps.node.team.id}
        aria-label={teamProps.node.team.label}
      >
        <button
          type="button"
          class="sidebar-agent-roster__team-header"
          aria-expanded={open() ? "true" : "false"}
          data-team-key={key()}
          onClick={() => toggleTeam(key())}
        >
          <span class="sidebar-agent-roster__team-chevron" aria-hidden="true">
            <Icon name={open() ? "chevronDown" : "chevronRight"} />
          </span>
          <Show when={teamProps.node.team.icon}>
            <span class="sidebar-agent-roster__team-icon" aria-hidden="true">
              {teamProps.node.team.icon}
            </span>
          </Show>
          <span class="sidebar-agent-roster__team-name">{teamProps.node.team.label}</span>
          <span class="sidebar-agent-roster__team-count">{countNodeAgents(teamProps.node)}</span>
        </button>
        <Show when={open()}>
          <div class="sidebar-agent-roster__team-body">
            <For each={teamProps.node.children} keyed={(node) => node.team.id}>
              {(node) => <TeamBlock node={node()} />}
            </For>
            <For each={teamProps.node.agents} keyed={(card) => card.id}>
              {(card) => <AgentGroup card={card()} />}
            </For>
          </div>
        </Show>
      </section>
    );
  };
  return (
    <openclaw-sidebar-agent-roster>
      {renderSessionListFrame(
        host,
        <div
          class="sidebar-agent-roster"
          ref={(node) => {
            rosterRoot = node;
          }}
        >
          <Show when={error()}>
            <button
              class="sidebar-agent-roster__link"
              onClick={() => void host().sessionData.refreshSidebarSessions()}
            >
              {t("agentsHome.loadFailed")}
            </button>
          </Show>
          <Show when={snapshot()?.loading && cards().length === 0}>
            <span role="status" aria-label={t("common.loading")} class="skeleton skeleton-line" />
          </Show>
          <Show when={showTeams()}>
            <div class="sidebar-agent-roster__teams-toolbar">
              <button
                type="button"
                class="sidebar-agent-roster__collapse-all"
                aria-label={t("agentChip.collapseAll")}
                aria-disabled={expandedTeamIds().length === 0 ? "true" : "false"}
                onClick={collapseAllTeams}
              >
                <Icon name="foldVertical" />
                <span>{t("agentChip.collapseAll")}</span>
              </button>
            </div>
          </Show>
          <Show when={pinnedCards().length > 0}>
            <section class="sidebar-pinned-agents" aria-label={t("agentsHome.pinnedAgents")}>
              <For each={pinnedCards()} keyed={(card) => card.id}>
                {(card) => {
                  const linkRef = createAgentLinkRef(card);
                  const active = () =>
                    isSessionRouteId(host().activeRouteId) &&
                    areUiSessionKeysEquivalent(host().getRouteSessionKey(), card().mainKey);
                  return (
                    <div
                      class="sidebar-pinned-agent session-row-host"
                      data-pinned-agent={card().id}
                      onContextMenu={(event) => openContextMenu(card().id, event)}
                      onKeyDown={(event) => openContextMenu(card().id, event)}
                    >
                      <openclaw-tooltip
                        class="sidebar-pinned-agent__tooltip"
                        prop:placement="right-start"
                      >
                        <a
                          ref={linkRef}
                          class="sidebar-pinned-agent__link"
                          data-agent-id={card().id}
                          href={card().target.href}
                          aria-label={card().name}
                          aria-current={active() ? "page" : undefined}
                          onClick={(event: MouseEvent) =>
                            handleNavigationClick(event, () => host().openMainSession(card().id))
                          }
                        >
                          <span class="sidebar-pinned-agent__avatar" aria-hidden="true">
                            <SessionGlyph
                              circular
                              content={<AgentIdentityAvatar agent={card()} />}
                              running={card().activeNow}
                              runVisibility={sessionRunVisibility}
                            />
                          </span>
                          <span class="sidebar-pinned-agent__name">{card().name}</span>
                        </a>
                        <span slot="content" class="sidebar-pinned-agent__card">
                          <span class="sidebar-pinned-agent__card-header">
                            <span class="sidebar-pinned-agent__avatar" aria-hidden="true">
                              <AgentIdentityAvatar agent={card()} />
                            </span>
                            <span>{card().name}</span>
                          </span>
                          <span class="sidebar-pinned-agent__preview">
                            {card().assistantPreview ||
                              t(
                                snapshot()?.loading
                                  ? "common.loading"
                                  : "agentsHome.noAssistantMessage",
                              )}
                          </span>
                        </span>
                      </openclaw-tooltip>
                    </div>
                  );
                }}
              </For>
            </section>
          </Show>
          <Show
            when={showTeams()}
            fallback={
              <>
                <For each={sessionCards()} keyed={(card) => card.id}>
                  {(card) => <AgentGroup card={card()} />}
                </For>
                <div
                  ref={rosterWindow.bind}
                  class="sidebar-agent-roster__window"
                  style={{ position: "relative", height: rosterWindow.height() }}
                >
                  <For each={rosterWindow.cards()} keyed={(card) => card.id}>
                    {(card, row) => <AgentGroup card={card()} row={row} />}
                  </For>
                </div>
              </>
            }
          >
            <div class="sidebar-agent-roster__teams">
              <For each={teamTree().roots} keyed={(node) => node.team.id}>
                {(node) => <TeamBlock node={node()} />}
              </For>
              <Show when={teamTree().ungrouped.length > 0}>
                <section
                  class="sidebar-agent-roster__team sidebar-agent-roster__team--ungrouped"
                  aria-label={t("agentChip.ungrouped")}
                >
                  <button
                    type="button"
                    class="sidebar-agent-roster__team-header"
                    aria-expanded={
                      expandedTeamIds().includes(UNGROUPED_TEAM_KEY) ? "true" : "false"
                    }
                    data-team-key={UNGROUPED_TEAM_KEY}
                    onClick={() => toggleTeam(UNGROUPED_TEAM_KEY)}
                  >
                    <span class="sidebar-agent-roster__team-chevron" aria-hidden="true">
                      <Icon
                        name={
                          expandedTeamIds().includes(UNGROUPED_TEAM_KEY)
                            ? "chevronDown"
                            : "chevronRight"
                        }
                      />
                    </span>
                    <span class="sidebar-agent-roster__team-name">{t("agentChip.ungrouped")}</span>
                    <span class="sidebar-agent-roster__team-count">
                      {teamTree().ungrouped.length}
                    </span>
                  </button>
                  <Show when={expandedTeamIds().includes(UNGROUPED_TEAM_KEY)}>
                    <div class="sidebar-agent-roster__team-body">
                      <For each={teamTree().ungrouped} keyed={(card) => card.id}>
                        {(card) => <AgentGroup card={card()} />}
                      </For>
                    </div>
                  </Show>
                </section>
              </Show>
            </div>
          </Show>
          <Show when={viewerHiddenTeams().length + viewerHiddenAgents().length > 0}>
            <section
              class="sidebar-agent-roster__team"
              aria-label={t("agentChip.hiddenFromPickers")}
            >
              <div
                class="sidebar-agent-roster__team-header"
                role="heading"
                aria-level="3"
                style={{ cursor: "default" }}
              >
                <span class="sidebar-agent-roster__team-chevron" aria-hidden="true">
                  <Icon name="eyeOff" />
                </span>
                <span class="sidebar-agent-roster__team-name">
                  {t("agentChip.hiddenFromPickers")}
                </span>
              </div>
              <div class="sidebar-agent-roster__team-body">
                <For each={viewerHiddenTeams()} keyed={(team) => team.id}>
                  {(team) => (
                    <button
                      type="button"
                      class="sidebar-agent-roster__team-header"
                      data-restore-team={team().id}
                      aria-label={t("agentChip.showNamed", { name: team().label })}
                      onClick={() => restoreHiddenTeam(team().id)}
                    >
                      <span class="sidebar-agent-roster__team-chevron" aria-hidden="true">
                        <Icon name="eye" />
                      </span>
                      <span class="sidebar-agent-roster__team-name">
                        {t("agentChip.showNamed", { name: team().label })}
                      </span>
                    </button>
                  )}
                </For>
                <For each={viewerHiddenAgents()} keyed={(agent) => agent.id}>
                  {(agent) => {
                    const label = () => normalizeAgentLabel(agent());
                    return (
                      <button
                        type="button"
                        class="sidebar-agent-roster__team-header"
                        data-restore-agent={agent().id}
                        aria-label={t("agentChip.showNamed", { name: label() })}
                        onClick={() => restoreHiddenAgent(agent().id)}
                      >
                        <span class="sidebar-agent-roster__team-chevron" aria-hidden="true">
                          <Icon name="eye" />
                        </span>
                        <span class="sidebar-agent-roster__team-name">
                          {t("agentChip.showNamed", { name: label() })}
                        </span>
                      </button>
                    );
                  }}
                </For>
                <Show when={viewerHiddenTeams().length + viewerHiddenAgents().length > 1}>
                  <button
                    type="button"
                    class="sidebar-agent-roster__team-header"
                    data-show-all-hidden
                    aria-label={t("agentChip.showAllHidden")}
                    onClick={showAllHidden}
                  >
                    <span class="sidebar-agent-roster__team-chevron" aria-hidden="true">
                      <Icon name="eye" />
                    </span>
                    <span class="sidebar-agent-roster__team-name">
                      {t("agentChip.showAllHidden")}
                    </span>
                  </button>
                </Show>
              </div>
            </section>
          </Show>
          <Show when={sectionsById().get("agent:multi")}>
            {(section) => (
              <SessionSection host={host()} section={section()} personHeaders={undefined} />
            )}
          </Show>
          <Show when={presented() && contextMenu()} keyed>
            {(menu) => (
              <Show when={cards().find((card) => card.id === menu.id)}>
                {(card) => agentMenu(card, menu)}
              </Show>
            )}
          </Show>
        </div>,
      )}
    </openclaw-sidebar-agent-roster>
  );

  function AgentGroup(groupProps: { card: ReturnType<typeof cards>[number]; row?: () => number }) {
    const card = () => groupProps.card;
    const linkRef = createAgentLinkRef(card);
    const mainKey = () => host().selectedAgentMainSessionKey(card().id);
    const section = createMemo(() => sessionSection(card().id));
    const position = createMemo(() => (section() ? undefined : rosterWindow.position(card().id)));
    const collapsed = createMemo(() => {
      const current = section();
      return current ? host().collapsedSessionSections.has(current.id) : false;
    });
    const parkedMain = createParkedProjection(
      () => host().visibleHomeSession(card().id),
      presented,
    );
    const main = createMemo(() => parkedMain());
    const summaryRows = createMemo(() => [
      ...(main() ? [main()!] : []),
      ...(section()?.rows ?? []),
    ]);
    const headerSummary = createMemo<TeamSessionSlotsProps>(() => {
      const rows = summaryRows();
      return {
        rows,
        includeChildren: true,
        childCount: 0,
        groupConflicts: rows.reduce((count, row) => count + (row.workspaceConflictCount ?? 0), 0),
        statusOnly: true,
      };
    });
    const active = () =>
      isSessionRouteId(host().activeRouteId) &&
      areUiSessionKeysEquivalent(host().getRouteSessionKey(), mainKey());
    return (
      <section
        class={[
          "sidebar-agent-roster__group",
          {
            "sidebar-agent-roster__group--windowed": position() !== undefined,
          },
        ]}
        style={{
          position: position() !== undefined ? "absolute" : undefined,
          "inset-inline": position() !== undefined ? "0" : undefined,
          top: position(),
        }}
        onFocusIn={() => rosterWindow.focus(card().id)}
        data-agent-group={card().id}
        aria-label={card().name}
      >
        <div
          class={[
            "sidebar-agent-roster__header session-row-host",
            {
              "sidebar-agent-roster__header--current": active(),
              "sidebar-agent-roster__header--sessions": section() !== undefined,
            },
          ]}
          onContextMenu={(event) => openContextMenu(card().id, event)}
          onKeyDown={(event) => openContextMenu(card().id, event)}
        >
          <a
            ref={linkRef}
            class="sidebar-agent-roster__row"
            data-agent-id={card().id}
            href={card().target.href}
            aria-current={active() ? "page" : undefined}
            onClick={(event: MouseEvent) =>
              handleNavigationClick(event, () => host().openMainSession(card().id))
            }
          >
            {renderListAvatar(
              "sidebar-agent-roster__avatar",
              () => (
                <Show
                  when={isDeleting(card().id)}
                  fallback={
                    <SessionGlyph
                      circular
                      content={<AgentIdentityAvatar agent={card()} />}
                      running={card().activeNow}
                      runVisibility={sessionRunVisibility}
                    />
                  }
                >
                  <span class="btn__spinner" />
                </Show>
              ),
              groupProps.row,
              true,
            )}
            <span class="sidebar-agent-roster__copy">
              <span class="sidebar-agent-roster__name">{card().name}</span>
              <Show when={card().assistantPreview}>
                <span class="sidebar-agent-roster__preview">{card().assistantPreview}</span>
              </Show>
              <Show when={card().activeNow}>
                <span class="sr-only">{t("agentsHome.working")}</span>
              </Show>
            </span>
          </a>
          <span class="sidebar-agent-roster__signals">
            <TeamSessionSlots {...headerSummary()} />
          </span>
          <span class="sidebar-agent-roster__actions">
            {agentMenu(card)}
            <Show when={section()}>
              {(current) => (
                <button
                  type="button"
                  class="sidebar-agent-roster__action"
                  aria-label={t("chat.sidebar.agentSessions", { agent: card().name })}
                  aria-expanded={collapsed() ? "false" : "true"}
                  onClick={() => host().toggleSection(current().id)}
                >
                  <Icon name={collapsed() ? "chevronRight" : "chevronDown"} />
                </button>
              )}
            </Show>
          </span>
        </div>
        <Show when={section()}>
          {(current) => (
            <SessionSection host={host()} section={current()} personHeaders={undefined} />
          )}
        </Show>
      </section>
    );
  }
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-sidebar-agent-roster": HTMLAttributes<HTMLElement>;
    }
  }
}
