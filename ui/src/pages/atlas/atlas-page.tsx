import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { registerAtlasEnglish } from "../../i18n/locales/en-atlas.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { connections, places, sources, type Kind, type Place, type Notice } from "./atlas-data.ts";
import {
  atlasTarget,
  createAtlas,
  matchesAtlasTarget,
  observeAtlas,
  type AtlasScope,
  type Receipt,
  type Snapshot,
} from "./atlas-owner.ts";
import { AtlasDetail, AtlasPlaces, AtlasSources } from "./atlas-panels.tsx";
import { AtlasSpace } from "./atlas-space.tsx";
import "./atlas.css";

registerEnglishCatalog(registerAtlasEnglish);
const priorities: Notice[] = ["decision", "input", "incident", "external", "blocked", "review"];
const kinds: Kind[] = ["boards", ...sources];
const locations: Place[] = [...places, "sms"];
const terms = ["SMS", "Systematic Mapping Study"] as const;
const personal = (row: Receipt) => row.notice === "decision" || row.notice === "input";
const keyOf = (row: Receipt) => row.token;
type Target = ReturnType<typeof atlasTarget>;
type Filter = "all" | "personal" | "highlights" | "changes";
function name(row: Receipt) {
  return row.title || t("atlasPage.unnamed");
}

function AtlasClassicPage() {
  const context = useApplication();
  const [scope, setScope] = createSignal<AtlasScope | null>(null);
  onSettled(() => observeAtlas(context, setScope));
  return (
    <Show keyed when={scope()} fallback={<p role="status">{t("atlasPage.offline")}</p>}>
      {(value) => createAtlasView(value)}
    </Show>
  );
}

function createAtlasView(scope: AtlasScope) {
  const [snapshot, setSnapshot] = createSignal<Snapshot>({
    saved: { bindings: {} },
    feeds: {},
    local: false,
  });
  const atlas = createAtlas(scope, setSnapshot);
  const [place, setPlace] = createSignal<Place>();
  const [filter, setFilter] = createSignal<Filter>("all");
  const [query, setQuery] = createSignal("");
  const [kind, setKind] = createSignal<Kind>();
  const [term, setTerm] = createSignal<(typeof terms)[number]>("SMS");
  const [limit, setLimit] = createSignal(6);
  const [matchLimit, setMatchLimit] = createSignal(6);
  const [playing, setPlaying] = createSignal(false);
  const [frameNumber, setFrameNumber] = createSignal(0);
  const [clearing, setClearing] = createSignal(false);
  let pane: HTMLElement | undefined;
  let results: HTMLElement | undefined;
  let trigger: HTMLElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const feeds = () => snapshot().feeds;
  const saved = () => snapshot().saved;
  const study = () => feeds().study;
  const area = (row: Receipt) => {
    const value = saved().bindings[row.token] ?? row.preset?.place;
    return row.messaging && (value === "sms" || value === "research") ? undefined : value;
  };
  const regular = createMemo(() => sources.flatMap((source) => feeds()[source]?.entries ?? []));
  const index = createMemo(
    () => new Map([...(study()?.entries ?? []), ...regular()].map((row) => [row.key, row])),
  );
  const candidates = createMemo(() =>
    (study()?.entries ?? []).filter((row) => !row.messaging && !area(row)),
  );
  const rows = createMemo(() => {
    const loaded = new Set(regular().map(keyOf));
    return [...index().values()]
      .filter((row) => loaded.has(row.token) || area(row))
      .toSorted(
        (a, b) =>
          Number(a.state === "archived") - Number(b.state === "archived") ||
          (b.updated ?? 0) - (a.updated ?? 0),
      );
  });
  const captureTarget = (row: Receipt) => atlasTarget(row, saved().bindings);
  const [trail, setTrail] = createSignal<Target[]>((path = []) => {
    const byKey = index();
    const bindings = saved().bindings;
    return path.every((item) => matchesAtlasTarget(item, byKey, bindings)) ? path : [];
  });
  const selected = createMemo(() => index().get(trail().at(-1)?.key ?? ""));
  const previous = () => trail().at(-2)?.key;
  const waiting = () =>
    study()?.status === "loading" ||
    sources.some((source) => !feeds()[source] || feeds()[source]?.status === "loading");
  const partial = createMemo(
    () =>
      waiting() ||
      (place() === "sms" &&
        (study()?.next !== undefined ||
          Boolean(study()?.rejected) ||
          study()?.status === "failed")) ||
      sources.some((source) => {
        const feed = feeds()[source];
        return (
          feed &&
          (feed.next !== undefined ||
            feed.rejected ||
            ["failed", "unavailable"].includes(feed.status))
        );
      }),
  );
  const count = (value: number) =>
    String(value) + (partial() ? " · " + t("atlasPage.partial") : "");
  const cardCount = createMemo(
    () => feeds().cards?.entries.filter((row) => row.kind === "cards").length ?? 0,
  );
  const matches = (row: Receipt, value?: Place) =>
    !value ||
    (value === "other" && !area(row)) ||
    (value === "research" && area(row) === "sms") ||
    area(row) === value;
  const section = createMemo(() => rows().filter((row) => matches(row, place())));
  const resume = createMemo(() => section().find((row) => row.token === saved().last));
  const highlights = createMemo(() =>
    section()
      .filter((row) => row.notice)
      .toSorted(
        (a, b) =>
          priorities.indexOf(a.notice ?? "review") - priorities.indexOf(b.notice ?? "review"),
      ),
  );
  const personalSignals = createMemo(() => highlights().filter(personal));
  const changes = createMemo(() =>
    section().filter(
      (row) => saved().baseline && saved().baseline?.items[row.token] !== row.fingerprint,
    ),
  );
  const visible = createMemo(() => {
    const group =
      filter() === "personal"
        ? personalSignals()
        : filter() === "highlights"
          ? highlights()
          : filter() === "changes"
            ? changes()
            : section();
    const search = query().trim().toLocaleLowerCase();
    return group.filter(
      (row) => (!kind() || row.kind === kind()) && row.title.toLocaleLowerCase().includes(search),
    );
  });
  const previewRoot = createMemo(() => {
    if (filter() === "all" && !query() && !kind()) {
      return (
        highlights().find((row) => row.edges.length) ??
        section().find((row) => row.edges.length && row.state !== "archived")
      );
    }
    return visible()[0];
  });
  const graph = createMemo(() => {
    const current = selected() ?? previewRoot();
    const context = current && area(current);
    const research =
      place() === "research" || place() === "sms" || context === "research" || context === "sms";
    return connections(
      [...index().values()].filter(
        (row) =>
          (area(row) === "private") === (context === "private") && !(research && row.messaging),
      ),
    );
  });
  const preview = createMemo(() => {
    const root = previewRoot();
    if (!root || selected()) {
      return [];
    }
    const { around, byKey } = graph();
    const edges = around.get(root.key) ?? [];
    const incoming = edges.findLast((edge) => edge.to === root.key && byKey.has(edge.from));
    const outgoing = edges.find(
      (edge) => edge.from === root.key && byKey.has(edge.to) && edge.to !== incoming?.from,
    );
    const path: { row: Receipt; relation?: string }[] = [];
    const from = incoming && index().get(incoming.from);
    const to = outgoing && index().get(outgoing.to);
    if (from) {
      path.push({ row: from });
    }
    path.push({ row: root, relation: incoming?.relation });
    if (to) {
      path.push({ row: to, relation: outgoing?.relation });
    }
    return path.length > 1 ? path : [];
  });
  function stop() {
    clearTimeout(timer);
    setPlaying(false);
  }
  function focus(get: () => HTMLElement | undefined) {
    onSettled(() => {
      const element = get();
      if (element?.isConnected) {
        element.focus({ preventScroll: true });
        element.scrollIntoView({ block: element === pane ? "start" : "nearest" });
      }
    });
  }
  function choose(row: Receipt, from?: HTMLElement) {
    stop();
    if (from) {
      trigger = from;
    }
    const item = captureTarget(row);
    setTrail((path) => (from ? [item] : [...path, item].slice(-30)));
    atlas.remember(row.token);
    focus(() => pane);
  }
  function back() {
    stop();
    const parent = previous();
    if (parent && graph().byKey.has(parent)) {
      setTrail((path) => path.slice(0, -1));
      const row = index().get(parent);
      if (row) {
        atlas.remember(row.token);
      }
      focus(() => pane);
    } else {
      setTrail([]);
      focus(() => (trigger?.isConnected ? trigger : results));
    }
  }
  function show(next: Filter, target = place()) {
    stop();
    setFilter(next);
    setLimit(6);
    setKind(undefined);
    setQuery("");
    setPlace(target);
    setTrail([]);
  }
  function searchStudy(value: (typeof terms)[number], more = false) {
    stop();
    setTerm(value);
    if (!more) {
      setMatchLimit(6);
      setTrail([]);
    }
    void atlas.searchStudy(value, more);
  }
  function choosePlace(item?: Place) {
    if (!item || place() === item) {
      reset();
      return;
    }
    show("all", item);
    if (item === "sms") {
      searchStudy("SMS");
    }
  }
  function reset() {
    show("all");
    setPlace(undefined);
  }
  function replay() {
    if (playing()) {
      stop();
      return;
    }
    show("changes");
    const frames = changes().map(captureTarget);
    let frame = 0;
    function step() {
      const item = frames[frame++];
      if (!item || !matchesAtlasTarget(item, index(), saved().bindings)) {
        stop();
        return;
      }
      setFrameNumber(frame);
      setPlaying(true);
      setTrail([item]);
      timer = setTimeout(step, 2500);
    }
    step();
  }
  function refresh() {
    stop();
    for (const source of sources) {
      void atlas.load(source);
    }
    if (place() === "sms") {
      searchStudy(term());
    }
  }
  onSettled(() => {
    void atlas.start();
    return () => {
      clearTimeout(timer);
      atlas.stop();
    };
  });
  return (
    <section class="atlas" aria-label={t("tabs.atlas")}>
      <header class="atlas-bar">
        <div>
          <small class="atlas-kicker">◈ {t("atlasPage.eyebrow")}</small>
          <h1>{t("tabs.atlas")}</h1>
        </div>
        <div class="atlas-tools">
          <Show when={resume()}>
            {(row) => (
              <button
                type="button"
                class="atlas-resume"
                onClick={(event) => choose(row(), event.currentTarget)}
              >
                ↶ {t("atlasPage.resume")} · {name(row())}
              </button>
            )}
          </Show>
          <button type="button" onClick={refresh}>
            ↻ {t("atlasPage.refresh")}
          </button>
        </div>
      </header>
      <div class="atlas-bar atlas-scope">
        <span>{t("atlasPage.scope", { agent: scope.agent ?? t("atlasPage.configured") })}</span>
        <span role="status">
          {!scope.allowed.length
            ? t("atlasPage.noScope")
            : waiting()
              ? t("atlasPage.working")
              : partial()
                ? t("atlasPage.refused")
                : t("atlasPage.fresh")}
        </span>
      </div>
      <AtlasPlaces
        place={place()}
        scope={scope}
        count={(item) => rows().filter((row) => matches(row, item)).length}
        onChoose={choosePlace}
      />
      <Show when={place() === "sms"}>
        <section class="atlas-panel atlas-search">
          <div class="atlas-bar">
            <h2>{t("atlasPage.findStudy")}</h2>
            <div class="atlas-tools">
              <For each={terms}>
                {(value) => (
                  <button
                    type="button"
                    disabled={!scope.allowed.includes("sessions")}
                    aria-pressed={term() === value ? "true" : "false"}
                    onClick={() => searchStudy(value)}
                  >
                    {value}
                  </button>
                )}
              </For>
            </div>
          </div>
          <small>{t("atlasPage.study")}</small>
          <div class="atlas-tools">
            <For each={candidates().slice(0, matchLimit())} keyed={keyOf}>
              {(row) => (
                <button type="button" onClick={(event) => choose(row(), event.currentTarget)}>
                  ⌕ {name(row())} ›
                </button>
              )}
            </For>
            <span role="status">
              {study()?.status === "loading"
                ? t("atlasPage.working")
                : study()?.status === "failed"
                  ? t("atlasPage.failed")
                  : study()?.status === "unavailable"
                    ? t("atlasPage.unavailable")
                    : !candidates().length
                      ? t("atlasPage.noCandidates")
                      : ""}
            </span>
            <Show when={study()?.rejected}>
              <small>{t("atlasPage.rejected", { count: String(study()?.rejected) })}</small>
            </Show>
            <Show when={candidates().length > matchLimit()}>
              <button type="button" onClick={() => setMatchLimit((n) => n + 6)}>
                {t("atlasPage.more")}
              </button>
            </Show>
            <Show when={study()?.next !== undefined && candidates().length <= matchLimit()}>
              <button
                type="button"
                disabled={study()?.status === "loading"}
                onClick={() => searchStudy(term(), true)}
              >
                {t("atlasPage.moreStudy")}
              </button>
            </Show>
          </div>
        </section>
      </Show>
      <div class="atlas-overview">
        <section class="atlas-panel">
          <div class="atlas-bar">
            <h2>
              <button
                type="button"
                onClick={() => show("personal")}
                aria-pressed={filter() === "personal" ? "true" : "false"}
              >
                {t("atlasPage.personal")} · {count(personalSignals().length)}
              </button>
            </h2>
            <button
              type="button"
              onClick={() => show("highlights")}
              aria-pressed={filter() === "highlights" ? "true" : "false"}
            >
              {t("atlasPage.highlights")} · {count(highlights().length)} ›
            </button>
          </div>
          <div class="atlas-bar">
            <small>{t("atlasPage.operator")}</small>
            <Show
              when={
                feeds().cards?.status === "ready" &&
                feeds().cards?.next === undefined &&
                !feeds().cards?.rejected
              }
            >
              <small>✓ {t("atlasPage.cardsRead", { count: String(cardCount()) })}</small>
            </Show>
            <Show when={feeds().cards?.next !== undefined}>
              <button
                type="button"
                class="atlas-extend"
                disabled={feeds().cards?.status === "loading"}
                onClick={() => {
                  stop();
                  void atlas.extendCards();
                }}
              >
                {t("atlasPage.extend", { count: String(cardCount()) })} →
              </button>
            </Show>
          </div>
          <For
            each={(filter() === "personal" ? personalSignals() : highlights()).slice(0, 3)}
            keyed={keyOf}
            fallback={<p>{waiting() ? t("atlasPage.working") : t("atlasPage.none")}</p>}
          >
            {(row) => (
              <button
                type="button"
                class="atlas-signal"
                data-tone={row().notice}
                aria-pressed={selected()?.key === row().key ? "true" : "false"}
                onClick={(event) => choose(row(), event.currentTarget)}
              >
                <b>◆ {t("atlasPage.notice." + row().notice)}</b>
                <span>
                  {name(row())}
                  <Show when={!place() && area(row())}>
                    <small>{t("atlasPage.place." + area(row()))}</small>
                  </Show>
                </span>
                <span>›</span>
              </button>
            )}
          </For>
        </section>
        <section class="atlas-panel">
          <div class="atlas-bar">
            <h2>
              <button
                type="button"
                aria-pressed={filter() === "changes" ? "true" : "false"}
                onClick={() => show("changes")}
              >
                {t("atlasPage.changes")} · {count(changes().length)}
              </button>
            </h2>
            <Show when={changes().length}>
              <button type="button" onClick={replay}>
                {playing() ? "■ " + t("atlasPage.stop") : "▷ " + t("atlasPage.play")}
              </button>
            </Show>
          </div>
          <p>
            {saved().baseline
              ? t("atlasPage.since", {
                  time: new Date(saved().baseline?.time ?? 0).toLocaleString(),
                })
              : t("atlasPage.baseline")}
          </p>
          <Show when={changes().length}>
            <div class="atlas-history">
              <For each={changes().slice(0, 6)} keyed={keyOf}>
                {(row, i) => (
                  <button
                    type="button"
                    title={name(row())}
                    aria-label={t("atlasPage.inspectChange", { title: name(row()) })}
                    aria-pressed={selected()?.key === row().key ? "true" : "false"}
                    onClick={(event) => choose(row(), event.currentTarget)}
                  >
                    {saved().baseline?.items[row().token] ? "↻" : "+"} {i() + 1}
                  </button>
                )}
              </For>
            </div>
            <small>
              ↻ {t("atlasPage.changed")} · + {t("atlasPage.appeared")}
            </small>
          </Show>
          <Show when={playing() && selected()}>
            {(row) => (
              <p aria-live="polite" class="atlas-frame">
                <b>
                  {frameNumber()} / {changes().length}
                </b>{" "}
                · {name(row())} · {row().state || t("atlasPage.unknown")}
              </p>
            )}
          </Show>
          <button
            type="button"
            class="atlas-primary"
            disabled={waiting() || !rows().length || playing()}
            onClick={() => {
              atlas.confirm();
              show("all");
            }}
          >
            {t("atlasPage.confirm")}
          </button>
          <small>{snapshot().local ? t("atlasPage.stored") : t("atlasPage.sessionOnly")}</small>
        </section>
      </div>
      <Show when={place() && !section().length && !waiting()}>
        <button
          type="button"
          class="atlas-primary"
          onClick={() => {
            reset();
            focus(() => results);
          }}
        >
          {t("atlasPage.pick")}
        </button>
      </Show>
      <Show when={preview().length}>
        <section class="atlas-panel atlas-graph">
          <h2>{t("atlasPage.path")}</h2>
          <div class="atlas-preview">
            <For each={preview()} keyed={(item) => item.row.token}>
              {(item) => (
                <>
                  <Show when={item().relation}>
                    {(rel) => (
                      <span>
                        {t("atlasPage.relation." + rel())}
                        <b aria-hidden="true">→</b>
                      </span>
                    )}
                  </Show>
                  <button
                    type="button"
                    class={{ "atlas-anchor": item().row.key === previewRoot()?.key }}
                    onClick={(event) => choose(item().row, event.currentTarget)}
                  >
                    <small>
                      {t("atlasPage.source." + item().row.kind)} ·{" "}
                      {item().row.state || t("atlasPage.unknown")}
                    </small>
                    <b>{name(item().row)}</b>
                  </button>
                </>
              )}
            </For>
          </div>
        </section>
      </Show>
      <Show when={selected()}>
        {(row) => (
          <section
            tabindex="-1"
            ref={(element) => {
              pane = element;
            }}
            class="atlas-focus"
            aria-label={t("atlasPage.focus")}
          >
            <AtlasDetail
              row={row()}
              graph={graph()}
              previous={previous()}
              onBack={back}
              onFollow={(key) => {
                const target = index().get(key);
                if (target) {
                  choose(target);
                }
              }}
              assignment={saved().bindings[row().token]}
              places={locations.filter(
                (v) => !row().messaging || (v !== "sms" && v !== "research"),
              )}
              onAssign={(value) => {
                stop();
                atlas.assign(row().token, value);
              }}
            />
          </section>
        )}
      </Show>
      <section
        class="atlas-panel"
        tabindex="-1"
        ref={(element) => {
          results = element;
        }}
      >
        <div class="atlas-bar">
          <h2>
            {t("atlasPage." + (filter() === "all" ? "explorer" : filter()))} ·{" "}
            {count(visible().length)}
          </h2>
          <div class="atlas-tools">
            <input
              type="search"
              aria-label={t("atlasPage.search")}
              placeholder={t("atlasPage.search")}
              value={query()}
              onInput={(event) => {
                setQuery(event.currentTarget.value);
                setLimit(6);
              }}
            />
            <select
              aria-label={t("atlasPage.kind")}
              value={kind() ?? ""}
              onChange={(event) => {
                setKind(kinds.find((value) => value === event.currentTarget.value));
                setLimit(6);
              }}
            >
              <option value="">{t("atlasPage.all")}</option>
              <For each={kinds}>
                {(item) => <option value={item}>{t("atlasPage.source." + item)}</option>}
              </For>
            </select>
          </div>
        </div>
        <small>{t(filter() === "changes" ? "atlasPage.comparisons" : "atlasPage.choose")}</small>
        <div class="atlas-catalog">
          <For
            each={visible().slice(0, limit())}
            keyed={keyOf}
            fallback={
              <p>
                {waiting()
                  ? t("atlasPage.working")
                  : filter() === "changes" && !changes().length && saved().baseline
                    ? t("atlasPage.noChanges")
                    : t("atlasPage.empty")}
              </p>
            }
          >
            {(row) => (
              <button
                type="button"
                class="atlas-result"
                aria-pressed={selected()?.key === row().key ? "true" : "false"}
                onClick={(event) => choose(row(), event.currentTarget)}
              >
                <span>{t("atlasPage.source." + row().kind)}</span>
                <b>{name(row())}</b>
                <span>
                  {area(row()) ? t("atlasPage.place." + area(row())) : ""}
                  {row().mixed ? (area(row()) ? " · " : "") + t("atlasPage.mixed") : ""}
                </span>
                <span>
                  {filter() === "changes"
                    ? t(
                        saved().baseline?.items[row().token]
                          ? "atlasPage.changed"
                          : "atlasPage.appeared",
                      )
                    : row().notice
                      ? t("atlasPage.notice." + row().notice)
                      : row().state}
                </span>
              </button>
            )}
          </For>
        </div>
        <Show when={visible().length > limit()}>
          <button type="button" onClick={() => setLimit((n) => n + 24)}>
            {t("atlasPage.more")}
          </button>
        </Show>
      </section>
      <AtlasSources
        scope={scope}
        feeds={feeds()}
        onLoad={(source, more) => {
          stop();
          void atlas.load(source, more);
        }}
      />
      <div class="atlas-tools">
        <button
          type="button"
          onClick={() => {
            if (clearing()) {
              atlas.forget();
              reset();
              setClearing(false);
            } else {
              setClearing(true);
            }
          }}
        >
          {t(clearing() ? "atlasPage.confirmClear" : "atlasPage.forget")}
        </button>
        <Show when={clearing()}>
          <button type="button" onClick={() => setClearing(false)}>
            {t("common.cancel")}
          </button>
        </Show>
      </div>
    </section>
  );
}

function AtlasSpacePage(props: { active: boolean }) {
  const context = useApplication();
  const [scope, setScope] = createSignal<AtlasScope | null>(null);
  onSettled(() => observeAtlas(context, setScope));
  return (
    <Show keyed when={scope()} fallback={<p role="status">{t("atlasPage.offline")}</p>}>
      {(value) => <AtlasSpace scope={value} active={props.active} />}
    </Show>
  );
}

export function AtlasPage() {
  const [view, setView] = createSignal<"space" | "classic">("space");
  return (
    <div class="atlas-views" data-view={view()}>
      <nav class="atlas-viewnav" aria-label={t("atlasPage.space.views")}>
        <button
          type="button"
          aria-pressed={view() === "space" ? "true" : "false"}
          onClick={() => setView("space")}
        >
          {t("atlasPage.space.viewSpace")}
        </button>
        <button
          type="button"
          aria-pressed={view() === "classic" ? "true" : "false"}
          onClick={() => setView("classic")}
        >
          {t("atlasPage.space.viewClassic")}
        </button>
      </nav>
      {/* Switching views must not cancel a confirmed write or discard a partial receipt.
          AtlasSpacePage still retires its keyed space on authority changes. */}
      <div hidden={view() !== "space"}>
        <AtlasSpacePage active={view() === "space"} />
      </div>
      <Show when={view() === "classic"}>
        <AtlasClassicPage />
      </Show>
    </div>
  );
}
