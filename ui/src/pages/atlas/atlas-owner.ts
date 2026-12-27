import { z } from "zod";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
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
async function digest(input: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function observeAtlas(
  context: ApplicationContext,
  publish: (scope: AtlasScope | null) => void,
) {
  const { gateway, agentSelection } = context;
  let identity = "";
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
    const user = selfUser?.id;
    const endpoint = gateway.connection.gatewayUrl.split(/[?#]/, 1)[0];
    const namespace = JSON.stringify([
      endpoint,
      context.basePath,
      user,
      auth?.role,
      auth?.scopes?.toSorted(),
      auth?.sessionCap,
      agent,
    ]);
    const next = JSON.stringify([
      gatewayPresentationScope(gateway).key,
      phase,
      namespace,
      allowed,
      auth?.recoveryScope,
      ready,
      client?.offlineRecoveryRetired,
    ]);
    if (current === client && handshake === hello && next === identity) {
      return;
    }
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
    publish({
      base: context.basePath,
      agent,
      allowed,
      admin: hasOperatorAdminAccess(auth),
      fallback: agent ?? gateway.snapshot.assistantAgentId ?? "",
      namespace: user ? namespace : undefined,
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
    stopGateway();
    stopAgent();
    stopEvents();
  };
}

export function createAtlas(scope: AtlasScope, publish: (snapshot: Snapshot) => void) {
  let retired = false;
  const storage = getSafeLocalStorage();
  let storageKey: string | undefined;
  let saved: Preferences = { bindings: {} };
  const feeds: Snapshot["feeds"] = {};
  const requests = new Map<Slot, AbortController>();
  const emit = () => {
    if (!retired) {
      publish({ feeds: { ...feeds }, saved, local: Boolean(storageKey) });
    }
  };
  function store(value: Preferences) {
    if (retired) {
      return;
    }
    saved = value;
    if (storageKey) {
      try {
        storage?.setItem(storageKey, JSON.stringify(saved));
      } catch {
        storageKey = undefined;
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
            const token = storageKey
              ? await digest(
                  JSON.stringify([
                    storageKey,
                    entry.key,
                    entry.kind === "sessions" ? entry.revision : null,
                  ]),
                )
              : entry.key;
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
      const combined = append && previous ? [...previous.entries, ...entries] : entries;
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
    if (pages > 1 && feeds[slot]?.next !== undefined && !signal.aborted) {
      return load(slot, true, pages - 1, search);
    }
    emit();
  }
  async function start() {
    if (storage && scope.namespace && globalThis.crypto?.subtle) {
      try {
        const key = "openclaw.atlas.v1." + (await digest(scope.namespace));
        if (retired) {
          return;
        }
        const raw = storage.getItem(key);
        if (raw) {
          saved = savedView.parse(JSON.parse(raw));
        }
        storageKey = key;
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
    stop() {
      retired = true;
      requests.forEach((request) => request.abort());
    },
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
          storageKey = undefined;
        }
      }
      emit();
    },
  };
}
