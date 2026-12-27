import { createMemo, createSignal, For, Show } from "solid-js";
import {
  isSettingsNavigationRoute,
  isSettingsNavigationRouteVisible,
  titleForRoute,
} from "../../app-navigation.ts";
import { pathForRoute, type RouteId } from "../../app-route-paths.ts";
import { t } from "../../lib/reactive/i18n.ts";
import {
  places,
  sources,
  type connections,
  type Entry,
  type Place,
  type Source,
} from "./atlas-data.ts";
import type { AtlasScope, Snapshot } from "./atlas-owner.ts";

const actions = {
  sessions: "thread",
  cards: "openCard",
  documents: "openDocument",
  projects: "openProjects",
  jobs: "openJob",
  boards: "open",
};
function when(value?: number) {
  return value ? new Date(value).toLocaleString() : t("atlasPage.unknown");
}

export function AtlasDetail(props: {
  row: Entry;
  graph: ReturnType<typeof connections>;
  previous?: string;
  onBack: () => void;
  onFollow: (key: string) => void;
  assignment?: Place;
  places: Place[];
  onAssign: (value?: Place) => void;
}) {
  const [linear, setLinear] = createSignal(false);
  const [all, setAll] = createSignal(false);
  const linked = createMemo(() => {
    const previous = props.previous;
    const key = props.row.key;
    const graph = props.graph;
    return (graph.around.get(key) ?? [])
      .map((edge) => {
        const incoming = edge.to === key;
        const target = incoming ? edge.from : edge.to;
        return { incoming, target, relation: edge.relation, row: graph.byKey.get(target) };
      })
      .toSorted((a, b) => Number(b.target === previous) - Number(a.target === previous));
  });
  const title = () => props.row.title || t("atlasPage.unnamed");
  return (
    <>
      <div class="atlas-bar">
        <button type="button" onClick={() => props.onBack()}>
          ← {t("atlasPage.back")}
        </button>
        <div class="atlas-tools">
          <button
            type="button"
            aria-pressed={!linear() ? "true" : "false"}
            onClick={() => setLinear(false)}
          >
            {t("atlasPage.map")}
          </button>
          <button
            type="button"
            aria-pressed={linear() ? "true" : "false"}
            onClick={() => setLinear(true)}
          >
            {t("atlasPage.list")}
          </button>
        </div>
      </div>
      <div class="atlas-detail">
        <section class="atlas-panel atlas-graph">
          <h2>
            {t("atlasPage.focus")} · {linked().length}
          </h2>
          <Show keyed when={props.row.key}>
            <div class="atlas-node" aria-live="polite">
              <small>
                {t("atlasPage.selected")} · {t("atlasPage.source." + props.row.kind)}
              </small>
              <b>{title()}</b>
            </div>
          </Show>
          <ul class={["atlas-edges", { "atlas-linear": linear() }]}>
            <For
              each={linked().slice(0, all() ? undefined : 6)}
              fallback={<li>{t("atlasPage.isolated")}</li>}
            >
              {(item) => (
                <li
                  class={{
                    "atlas-path": item.target === props.previous,
                    "atlas-incoming": item.incoming,
                  }}
                >
                  <span>
                    <Show
                      when={linear()}
                      fallback={
                        <>
                          <span class="atlas-direction">{item.incoming ? "← " : "→ "}</span>
                          {t("atlasPage.relation." + item.relation)}
                        </>
                      }
                    >
                      {t("atlasPage.sentence", {
                        from: item.incoming ? item.row?.title || t("atlasPage.outside") : title(),
                        action: t("atlasPage.relation." + item.relation),
                        to: item.incoming ? title() : item.row?.title || t("atlasPage.outside"),
                      })}
                    </Show>
                  </span>
                  <button
                    type="button"
                    disabled={!item.row}
                    onClick={() => {
                      setAll(false);
                      props.onFollow(item.target);
                    }}
                  >
                    <Show when={item.row} fallback={t("atlasPage.outside")}>
                      {(row) => (
                        <>
                          <small>
                            {t("atlasPage.source." + row().kind)} ·{" "}
                            {row().state || t("atlasPage.unknown")}
                          </small>
                          <b>{row().title || t("atlasPage.unnamed")}</b>
                        </>
                      )}
                    </Show>
                  </button>
                </li>
              )}
            </For>
          </ul>
          <Show when={!all() && linked().length > 6}>
            <button type="button" onClick={() => setAll(true)}>
              {t("atlasPage.showAll")}
            </button>
          </Show>
        </section>
        <aside class="atlas-panel atlas-inspector">
          <div class="atlas-bar">
            <h2>{t("atlasPage.inspector")}</h2>
            <small>{t("atlasPage.source." + props.row.kind)}</small>
          </div>
          <b class="atlas-current">{title()}</b>
          <Show when={props.row.mixed}>
            <strong>{t("atlasPage.mixed")}</strong>
          </Show>
          <dl>
            <Show when={props.row.board}>
              <dt>{t("atlasPage.board")}</dt>
              <dd>
                {props.graph.byKey.get("boards:" + props.row.board)?.title ||
                  t("atlasPage.unknown")}
              </dd>
            </Show>
            <dt>{t("atlasPage.status")}</dt>
            <dd>{props.row.state || t("atlasPage.unknown")}</dd>
            <dt>{t("atlasPage.owner")}</dt>
            <dd>{props.row.owner || t("atlasPage.unknown")}</dd>
            <dt>{t("atlasPage.updated")}</dt>
            <dd>{when(props.row.updated)}</dd>
            <Show when={props.row.kind === "cards"}>
              <dt>{t("atlasPage.proof")}</dt>
              <dd>{props.row.proof ?? t("atlasPage.unknown")}</dd>
              <dt>{t("atlasPage.artifacts")}</dt>
              <dd>{props.row.artifacts}</dd>
            </Show>
          </dl>
          <Show when={props.row.notice}>
            {(notice) => (
              <p>
                <b>{t("atlasPage.notice." + notice())} · </b>
                {t("atlasPage.next." + notice())}
              </p>
            )}
          </Show>
          <Show when={props.row.href} fallback={<p>{t("atlasPage.outside")}</p>}>
            {(url) => (
              <>
                <a href={url()} target="_blank" rel="noopener noreferrer" class="atlas-primary">
                  {t("atlasPage." + actions[props.row.kind])}
                </a>
                <small>{t("atlasPage.return")}</small>
              </>
            )}
          </Show>
          <label>
            {t("atlasPage.assignment")}
            <select
              value={props.assignment ?? ""}
              onChange={(event) =>
                props.onAssign(props.places.find((value) => value === event.currentTarget.value))
              }
            >
              <option value="">
                {props.row.preset
                  ? t("atlasPage.auto", { place: t("atlasPage.place." + props.row.preset.place) })
                  : t("atlasPage.unassigned")}
              </option>
              <For each={props.places}>
                {(place) => (
                  <option value={place}>
                    {place === "other" ? t("atlasPage.optOut") : t("atlasPage.place." + place)}
                  </option>
                )}
              </For>
            </select>
          </label>
          <Show when={props.row.preset}>
            {(rule) => (
              <small>
                {t(rule().via === "board" ? "atlasPage.byBoard" : "atlasPage.byLabel", {
                  value: rule().value,
                  place: t("atlasPage.place." + rule().place),
                })}
              </small>
            )}
          </Show>
          <small>{t("atlasPage.byHand")}</small>
        </aside>
      </div>
    </>
  );
}

const icons = {
  research: "M3 8l9-5 9 5-9 5z M6 10v6q6 5 12 0v-6 M21 8v9",
  work: "M3 7h18v13H3z M9 7V4h6v3 M3 11q9 5 18 0 M12 13v3",
  private: "M3 11l9-8 9 8 M5 10v11h5v-6h4v6h5V10",
  operations: "M3 6h18v12H3z M6 10h1 M10 10h8 M6 14h1 M10 14h8",
  experiments: "M8 3h8 M10 3v7L4 19q-1 2 2 2h12q3 0 2-2l-6-9V3 M8 14h8",
  other: "M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z",
};
const gateways: Record<Place, RouteId> = {
  work: "projects",
  private: "sessions",
  operations: "systems",
  experiments: "workboard",
  other: "dashboards",
  research: "search",
  sms: "sessions",
};

export function AtlasPlaces(props: {
  scope: AtlasScope;
  place?: Place;
  count: (item: Place) => number;
  onChoose: (item?: Place) => void;
}) {
  const targetRoute = () => gateways[props.place ?? "other"];
  const canOpen = () => {
    switch (targetRoute()) {
      case "projects":
        return props.scope.allowed.includes("projects");
      case "workboard":
        return props.scope.allowed.includes("cards");
      case "sessions":
        return props.scope.allowed.includes("sessions");
      default:
        return true;
    }
  };
  return (
    <>
      {" "}
      <nav class="atlas-places" aria-label={t("atlasPage.places")}>
        <For each={places}>
          {(item) => (
            <button
              type="button"
              data-place={item}
              aria-pressed={props.place === item ? "true" : "false"}
              onClick={() => props.onChoose(item)}
            >
              <span aria-hidden="true">
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.7"
                  stroke-linejoin="round"
                  stroke-linecap="round"
                >
                  <path d={icons[item]} />
                </svg>
              </span>
              <strong>{props.count(item)}</strong>
              <b>{t("atlasPage.place." + item)}</b>
            </button>
          )}
        </For>
      </nav>
      <div class="atlas-bar atlas-quick">
        <button
          type="button"
          aria-pressed={props.place === "sms" ? "true" : "false"}
          onClick={() => props.onChoose("sms")}
        >
          ⌕ {t("atlasPage.place.sms")} · {props.count("sms")}
        </button>
        <Show when={props.place} fallback={<small>{t("atlasPage.defaults")}</small>}>
          {(item) => (
            <div class="atlas-tools">
              <small>{t("atlasPage.hints." + item())}</small>
              <Show when={canOpen()} fallback={<small>{t("atlasPage.unavailable")}</small>}>
                <a
                  href={pathForRoute(targetRoute(), props.scope.base)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t("atlasPage.gateway." + item())} ↗
                </a>
              </Show>
            </div>
          )}
        </Show>
        <button type="button" onClick={() => props.onChoose()}>
          {t("atlasPage.reset")}
        </button>
      </div>
    </>
  );
}

const directory: RouteId[] = [
  "sessions",
  "projects",
  "worktrees",
  "dashboards",
  "workboard",
  "channels",
  "communications",
  "agents",
  "cron",
  "activity",
  "approvals",
  "memory",
  "search",
  "systems",
  "devices",
  "apps",
  "portals",
  "skills",
  "plugins",
  "templates",
  "model-providers",
  "usage",
  "logs",
  "settings",
];
const labels = { loading: "working", ready: "ready", failed: "failed", unavailable: "unavailable" };
export function AtlasSources(props: {
  scope: AtlasScope;
  feeds: Snapshot["feeds"];
  onLoad: (source: Source, more: boolean) => void;
}) {
  const allowed = () =>
    directory.filter((route) => {
      if (route === "workboard") {
        return props.scope.allowed.includes("cards");
      }
      if (route === "projects") {
        return props.scope.allowed.includes("projects");
      }
      if (route === "cron") {
        return props.scope.allowed.includes("jobs");
      }
      return (
        !isSettingsNavigationRoute(route) ||
        isSettingsNavigationRouteVisible(route, props.scope.admin)
      );
    });
  return (
    <section class="atlas-panel">
      <h2>{t("atlasPage.sources")}</h2>
      <For each={sources}>
        {(source) => {
          const feed = () => props.feeds[source];
          const label = () => t("atlasPage.source." + source);
          const more = () => feed()?.next !== undefined;
          const action = () =>
            t(
              "atlasPage." +
                (more() ? "loadMore" : feed()?.status === "failed" ? "retry" : "refresh"),
            );
          return (
            <div class="atlas-feed">
              <b>
                {label()} · {feed()?.entries.length ?? 0}
              </b>
              <span>
                {t("atlasPage." + labels[feed()?.status ?? "loading"])}
                <Show when={more()}> · {t("atlasPage.pending")}</Show>
                <Show when={feed()?.rejected}>
                  {" "}
                  · {t("atlasPage.rejected", { count: String(feed()?.rejected) })}
                </Show>
              </span>
              <small>
                {t("atlasPage.checked")} · {when(feed()?.received)}
              </small>
              <Show when={feed()?.status !== "unavailable"}>
                <button
                  type="button"
                  disabled={feed()?.status === "loading"}
                  aria-label={action() + " · " + label()}
                  onClick={() => props.onLoad(source, more())}
                >
                  {action()}
                </button>
              </Show>
            </div>
          );
        }}
      </For>
      <h2>{t("atlasPage.directory")}</h2>
      <nav class="atlas-tools" aria-label={t("atlasPage.directory")}>
        <For each={allowed()}>
          {(route) => (
            <a
              href={pathForRoute(route, props.scope.base)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {titleForRoute(route, t)} ↗
            </a>
          )}
        </For>
      </nav>
      <p>{t("atlasPage.gaps")}</p>
    </section>
  );
}
