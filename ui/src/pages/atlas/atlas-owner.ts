import { z } from "zod";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorAdminAccess, hasOperatorReadAccess } from "../../app/operator-access.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { getSafeLocalStorage } from "../../local-storage.ts";
import {
  methods,
  parameters,
  places,
  readPage,
  sources,
  type Entry,
  type Place,
  type Source,
  type Page,
} from "./atlas-data.ts";

const digestKey = z.string().regex(/^[a-f0-9]{64}$/);
const savedView = z.object({
  last: digestKey.optional(),
  bindings: z.record(digestKey, z.enum([...places, "sms"])).default({}),
  baseline: z.object({ time: z.number(), items: z.record(digestKey, digestKey) }).optional(),
});
type Preferences = z.infer<typeof savedView>;
export type Receipt = Entry & { token: string; fingerprint: string };
type Slot = Source | "study";
type Feed = Omit<Page, "entries"> & {
  entries: Receipt[];
  status: "loading" | "ready" | "failed" | "unavailable";
  received?: number;
};
export type AtlasScope = {
  agent: string | null;
  admin: boolean;
  read?: boolean;
  spaceRead?: boolean;
  spaceWrite?: boolean;
  signal?: AbortSignal;
  allowed: Source[];
  base: string;
  fallback: string;
  namespace?: string;
  request: (method: string, params: object, signal: AbortSignal) => Promise<unknown>;
};
export type Snapshot = {
  feeds: Partial<Record<Slot, Feed>>;
  saved: Preferences;
  local: boolean;
};
export function atlasTarget(row: Receipt, bindings: Preferences["bindings"]) {
  return {
    key: row.key,
    token: row.token,
    private: (bindings[row.token] ?? row.preset?.place) === "private",
  };
}

export function matchesAtlasTarget(
  target: ReturnType<typeof atlasTarget>,
  rows: ReadonlyMap<string, Receipt>,
  bindings: Preferences["bindings"],
) {
  const row = rows.get(target.key);
  return row?.token === target.token && atlasTarget(row, bindings).private === target.private;
}

async function digest(input: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function observeAtlas(
  context: Pick<ApplicationContext, "gateway" | "agentSelection" | "basePath">,
  publish: (scope: AtlasScope | null) => void,
) {
  const { gateway, agentSelection } = context;
  let identity = "";
  let generation: AbortController | undefined;
  let current: typeof gateway.snapshot.client = null;
  let handshake: typeof gateway.snapshot.hello = null;
  function sync() {
    const { client, phase, selfUser, hello } = gateway.snapshot;
    const agent = agentSelection.state.scopeId;
    const auth = hello?.auth;
    const ready = client?.recoveryScopeReady;
    const allowed = sources.filter((source) =>
      canCallGatewayMethod(gateway.snapshot, methods[source], "operator.read"),
    );
    const spaceRead = canCallGatewayMethod(
      gateway.snapshot,
      "workboard.cards.overview",
      "operator.read",
    );
    const spaceWrite =
      canCallGatewayMethod(gateway.snapshot, "workboard.cards.comment", "operator.write") &&
      canCallGatewayMethod(gateway.snapshot, "workboard.cards.move", "operator.write");
    const user = selfUser?.id;
    const endpoint = gateway.connection.gatewayUrl.split(/[?#]/, 1)[0];
    const recovery = auth?.recoveryScope;
    const namespace = JSON.stringify([
      endpoint,
      context.basePath,
      user,
      selfUser?.identity?.id,
      auth?.role,
      auth?.scopes?.toSorted(),
      auth?.sessionCap,
      agent,
      recovery,
    ]);
    const next = JSON.stringify([
      gatewayPresentationScope(gateway).key,
      phase,
      namespace,
      allowed,
      spaceRead,
      spaceWrite,
      ready,
      client?.offlineRecoveryRetired,
    ]);
    if (current === client && handshake === hello && next === identity) {
      return;
    }
    generation?.abort();
    current = client;
    handshake = hello;
    identity = next;
    if (
      !client ||
      phase !== "connected" ||
      !auth ||
      client.offlineRecoveryRetired ||
      ready === false
    ) {
      publish(null);
      return;
    }
    generation = new AbortController();
    publish({
      signal: generation.signal,
      read: Array.isArray(auth.scopes) && hasOperatorReadAccess(auth),
      spaceRead,
      spaceWrite,
      base: context.basePath,
      agent,
      allowed,
      admin: hasOperatorAdminAccess(auth),
      fallback: agent ?? gateway.snapshot.assistantAgentId ?? "",
      namespace: user && recovery ? namespace : undefined,
      request: (method, params, signal) => client.request(method, params, { signal }),
    });
  }
  const stopGateway = gateway.subscribe(sync);
  const stopAgent = agentSelection.subscribe(sync);
  const stopEvents = gateway.subscribeEvents((event) => {
    const payload = event.payload;
    if (
      event.event === "sessions.changed" &&
      payload &&
      typeof payload === "object" &&
      "reason" in payload &&
      [
        "sharing",
        "owner",
        "participants",
        "participant",
        "visibility",
        "profile-identity",
        "access",
        "delete",
      ].includes(String(payload.reason))
    ) {
      identity = "";
      sync();
    }
  });
  sync();
  return () => {
    generation?.abort();
    stopGateway();
    stopAgent();
    stopEvents();
  };
}

function reconcileSessions(feeds: Snapshot["feeds"]) {
  const { sessions, study } = feeds;
  if (!sessions || !study) {
    return true;
  }
  const current = new Map(sessions.entries.map((row) => [row.key, row]));
  let conflict = false;
  for (const match of study.entries) {
    const row = current.get(match.key);
    if (!row || row.fingerprint === match.fingerprint) {
      continue;
    }
    if (
      row.token !== match.token ||
      row.updated == null ||
      match.updated == null ||
      row.updated === match.updated
    ) {
      current.delete(match.key);
      conflict = true;
    } else if (match.updated > row.updated) {
      current.set(match.key, match);
    }
  }
  feeds.sessions = { ...sessions, entries: [...current.values()] };
  feeds.study = {
    ...study,
    entries: study.entries.map((row) => current.get(row.key) ?? row),
  };
  return !conflict;
}

export function createAtlas(scope: AtlasScope, publish: (snapshot: Snapshot) => void) {
  let retired = scope.signal?.aborted ?? false;
  const storage = getSafeLocalStorage();
  let storageKey: string | undefined;
  let writable = false;
  let saved: Preferences = { bindings: {} };
  const feeds: Snapshot["feeds"] = {};
  const requests = new Map<Slot, AbortController>();
  function stop() {
    retired = true;
    requests.forEach((request) => request.abort());
    stopAbort?.();
  }
  const stopAbort = scope.signal ? listen(scope.signal, "abort", stop, { once: true }) : undefined;
  const emit = () => {
    if (!retired) {
      publish({ feeds: { ...feeds }, saved, local: writable });
    }
  };
  function store(value: Preferences) {
    if (retired) {
      return;
    }
    saved = value;
    if (storageKey && writable) {
      try {
        storage?.setItem(storageKey, JSON.stringify(saved));
      } catch {
        writable = false;
      }
    }
    emit();
  }
  function clearSearch() {
    requests.get("study")?.abort();
    delete feeds.study;
  }
  async function load(slot: Slot, append = false, pages = 1, search?: string): Promise<void> {
    const source = slot === "study" ? "sessions" : slot;
    if (retired) {
      return;
    }
    if (slot === "sessions" && !append) {
      clearSearch();
    }
    const previous = feeds[slot];
    const after = append ? previous?.next : undefined;
    if (append && after === undefined) {
      return;
    }
    requests.get(slot)?.abort();
    const controller = new AbortController();
    requests.set(slot, controller);
    const { signal } = controller;
    const empty = { entries: [], rejected: 0 };
    if (!scope.allowed.includes(source)) {
      feeds[slot] = { ...empty, status: "unavailable" };
      emit();
      return;
    }
    feeds[slot] = {
      ...(append || slot !== "study" ? (previous ?? empty) : empty),
      status: "loading",
    };
    emit();
    try {
      const response = await scope.request(
        methods[source],
        parameters(source, after, scope.agent, search),
        signal,
      );
      if (signal.aborted) {
        return;
      }
      const page = readPage(source, response, scope.base, scope.fallback, after);
      const entries = await Promise.all(
        page.entries
          .filter((row) => slot !== "study" || (!row.messaging && row.title))
          .map(async (entry) => {
            const identity = JSON.stringify([
              storageKey,
              entry.key,
              entry.board,
              entry.preset?.place === "private",
              entry.messaging,
              entry.kind === "sessions" ? [entry.revision, entry.owner] : null,
            ]);
            const token = storageKey ? await digest(identity) : identity;
            const version = JSON.stringify([
              token,
              entry.updated,
              entry.state,
              entry.revision,
              entry.notice,
              entry.proof,
              entry.artifacts,
              entry.edges,
              entry.title,
              entry.owner,
              entry.preset,
              entry.messaging,
            ]);
            const fingerprint = storageKey ? await digest(version) : version;
            return Object.assign(entry, { token, fingerprint });
          }),
      );
      if (signal.aborted) {
        return;
      }
      const combined = append ? [...(feeds[slot]?.entries ?? []), ...entries] : entries;
      feeds[slot] = {
        status: "ready",
        received: Date.now(),
        entries: [...new Map(combined.map((row) => [row.key, row])).values()],
        next: page.next,
        rejected: page.rejected + (append ? (previous?.rejected ?? 0) : 0),
      };
    } catch {
      if (signal.aborted) {
        return;
      }
      if (slot === "sessions") {
        clearSearch();
      } else if (slot === "study") {
        requests.get("sessions")?.abort();
        feeds.sessions = { ...empty, status: "failed" };
      }
      feeds[slot] = { ...empty, status: "failed" };
    }
    if (source === "sessions" && !reconcileSessions(feeds)) {
      return load("sessions");
    }
    if (pages > 1 && feeds[slot]?.next !== undefined && !signal.aborted) {
      return load(slot, true, pages - 1, search);
    }
    emit();
  }
  async function start() {
    if (storage && scope.namespace && globalThis.crypto?.subtle) {
      try {
        const key = "openclaw.atlas.v2." + (await digest(scope.namespace));
        if (retired) {
          return;
        }
        const raw = storage.getItem(key);
        if (raw) {
          saved = savedView.parse(JSON.parse(raw));
        }
        storageKey = key;
        writable = true;
      } catch {
        storageKey = undefined;
      }
    }
    if (!retired) {
      sources.forEach((source) => void load(source));
    }
  }
  return {
    start,
    load: (source: Source, append = false) => load(source, append),
    extendCards: () => load("cards", true, 5),
    searchStudy: (term: "SMS" | "Systematic Mapping Study", more = false) =>
      load("study", more, 1, term),
    stop,
    remember(last: string) {
      store({ ...saved, last });
    },
    assign(token: string, place?: Place) {
      const bindings = { ...saved.bindings };
      if (place) {
        bindings[token] = place;
      } else {
        delete bindings[token];
      }
      store({ ...saved, bindings });
    },
    confirm() {
      const items: Record<string, string> = {};
      for (const feed of Object.values(feeds)) {
        if (feed.status === "ready") {
          for (const entry of feed.entries) {
            items[entry.token] = entry.fingerprint;
          }
        }
      }
      store({ ...saved, baseline: { time: Date.now(), items } });
    },
    forget() {
      if (retired) {
        return;
      }
      saved = { bindings: {} };
      if (storageKey) {
        try {
          storage?.removeItem(storageKey);
        } catch {
          writable = false;
        }
      }
      emit();
    },
  };
}
