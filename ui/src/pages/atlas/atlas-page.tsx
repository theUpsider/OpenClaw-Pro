import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { registerAtlasEnglish } from "../../i18n/locales/en-atlas.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { connections, places, sources, type Kind, type Place, type Notice } from "./atlas-data.ts";
import {
  createAtlas,
  observeAtlas,
  type AtlasScope,
  type Receipt,
  type Snapshot,
} from "./atlas-owner.ts";
import { AtlasDetail, AtlasSources } from "./atlas-panels.tsx";
import "./atlas.css";

registerEnglishCatalog(registerAtlasEnglish);
const priorities: Notice[] = ["decision", "input", "incident", "external", "blocked", "review"];
const kinds: Kind[] = ["boards", ...sources];
const locations: Place[] = [...places, "sms"];
const symbols = ["⌬", "▣", "◇", "◎", "△", "⋯"];
const personal = (row: Receipt) => row.notice === "decision" || row.notice === "input";
const keyOf = (row: Receipt) => row.key;
type Filter = "all" | "personal" | "highlights" | "changes";
function name(row: Receipt) {
  return row.title || t("atlasPage.unnamed");
}

export function AtlasPage() {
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
  const [limit, setLimit] = createSignal(24);
  const [trail, setTrail] = createSignal<string[]>([]);
  const [playing, setPlaying] = createSignal(false);
  const [clearing, setClearing] = createSignal(false);
  let pane: HTMLElement | undefined;
  let results: HTMLElement | undefined;
  let trigger: HTMLElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const feeds = () => snapshot().feeds;
  const saved = () => snapshot().saved;
  const rows = createMemo(() =>
    sources
      .flatMap((source) => feeds()[source]?.entries ?? [])
      .toSorted((a, b) => (b.updated ?? 0) - (a.updated ?? 0)),
  );
  const graph = createMemo(() => connections(rows()));
  const index = createMemo(() => new Map(rows().map((row) => [row.key, row])));
  const selected = createMemo(() => index().get(trail().at(-1) ?? ""));
  const previous = () => trail().at(-2);
  const resume = createMemo(() => rows().find((row) => row.token === saved().last));
  const waiting = () =>
    sources.some((source) => !feeds()[source] || feeds()[source]?.status === "loading");
  const partial = () =>
    sources.some((source) => {
      const feed = feeds()[source];
      return (
        feed &&
        (feed.next !== undefined ||
          feed.rejected ||
          ["failed", "unavailable"].includes(feed.status))
      );
    });
  const area = (row: Receipt) => saved().bindings[row.token];
  const matches = (row: Receipt, value?: Place) =>
    !value ||
    (value === "other" && !area(row)) ||
    (value === "research" && area(row) === "sms") ||
    area(row) === value;
  const section = createMemo(() => rows().filter((row) => matches(row, place())));
  const highlights = createMemo(() =>
    section()
      .filter((row) => row.notice)
      .toSorted(
        (a, b) =>
          priorities.indexOf(a.notice ?? "review") - priorities.indexOf(b.notice ?? "review"),
      ),
  );
  const changes = createMemo(() =>
    section().filter(
      (row) => saved().baseline && saved().baseline?.items[row.token] !== row.fingerprint,
    ),
  );
  const visible = createMemo(() => {
    const group =
      filter() === "personal"
        ? highlights().filter(personal)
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
    setTrail((path) => (from ? [row.key] : [...path, row.key].slice(-30)));
    atlas.remember(row.token);
    focus(() => pane);
  }
  function back() {
    stop();
    const parent = previous();
    if (parent && index().has(parent)) {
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
    setLimit(24);
    setKind(undefined);
    setQuery("");
    setPlace(target);
    setTrail([]);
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
    const frames = changes().map(keyOf);
    let frame = 0;
    function step() {
      const key = frames[frame++];
      if (!key || !index().has(key)) {
        stop();
        return;
      }
      setPlaying(true);
      setTrail([key]);
      timer = setTimeout(step, 2500);
    }
    step();
  }
  function refresh() {
    stop();
    for (const source of sources) {
      void atlas.load(source);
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
      <div class="atlas-overview">
        <section class="atlas-panel">
          <div class="atlas-bar">
            <h2>
              <button
                type="button"
                onClick={() => show("personal")}
                aria-pressed={filter() === "personal" ? "true" : "false"}
              >
                {t("atlasPage.personal")} · {highlights().filter(personal).length}
              </button>
            </h2>
            <button
              type="button"
              onClick={() => show("highlights")}
              aria-pressed={filter() === "highlights" ? "true" : "false"}
            >
              {t("atlasPage.highlights")} · {highlights().length} ›
            </button>
          </div>
          <small>{t("atlasPage.operator")}</small>
          <For
            each={highlights().slice(0, 3)}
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
                <span>{name(row())}</span>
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
                {t("atlasPage.changes")} · {changes().length}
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
          <Show when={playing() && selected()}>
            {(row) => (
              <p aria-live="polite" class="atlas-frame">
                {name(row())} · {row().state || t("atlasPage.unknown")}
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
      <nav class="atlas-places" aria-label={t("atlasPage.places")}>
        <For each={places}>
          {(item, i) => (
            <button
              type="button"
              aria-pressed={place() === item ? "true" : "false"}
              onClick={() => (place() === item ? reset() : show("all", item))}
            >
              <span aria-hidden="true">{symbols[i()]}</span>
              <b>{t("atlasPage.place." + item)}</b>
              <strong>{rows().filter((row) => matches(row, item)).length}</strong>
            </button>
          )}
        </For>
      </nav>
      <div class="atlas-bar">
        <button
          type="button"
          aria-pressed={place() === "sms" ? "true" : "false"}
          onClick={() => (place() === "sms" ? reset() : show("all", "sms"))}
        >
          {t("atlasPage.place.sms")} · {rows().filter((row) => area(row) === "sms").length}
        </button>
        <button type="button" onClick={reset}>
          {t("atlasPage.reset")}
        </button>
      </div>
      <Show when={place() === "sms"}>
        <p>{t("atlasPage.study")}</p>
      </Show>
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
              assignment={area(row())}
              places={locations}
              onAssign={(value) => atlas.assign(row().token, value)}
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
            {t("atlasPage." + (filter() === "all" ? "explorer" : filter()))} · {visible().length}
          </h2>
          <div class="atlas-tools">
            <input
              type="search"
              aria-label={t("atlasPage.search")}
              placeholder={t("atlasPage.search")}
              value={query()}
              onInput={(event) => {
                setQuery(event.currentTarget.value);
                setLimit(24);
              }}
            />
            <select
              aria-label={t("atlasPage.kind")}
              value={kind() ?? ""}
              onChange={(event) => {
                setKind(kinds.find((value) => value === event.currentTarget.value));
                setLimit(24);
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
                {row().mixed
                  ? t("atlasPage.mixed")
                  : area(row())
                    ? t("atlasPage.place." + area(row()))
                    : ""}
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
