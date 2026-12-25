import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  isWorkboardReadRefused,
  workboardReadAccess,
  type WorkboardReadAccess,
} from "./api/gateway.ts";
import { normalizeWorkboardChange } from "./lib/workboard/change-payload.ts";
import { normalizeCardsPayload } from "./lib/workboard/normalization.ts";
import { WorkboardReadRetry } from "./lib/workboard/read-retry.ts";
import { WORKBOARD_CHANGED_EVENT, type WorkboardCard } from "./lib/workboard/types.ts";

export type WorkboardSessionCards = {
  cards(): readonly WorkboardCard[];
  sync(sessionKey: string, active: boolean): void;
  dispose(): void;
};

export type WorkboardSessionCardQueries = {
  observe(onChange: () => void): WorkboardSessionCards;
  dispose(): void;
};

type Consumer = { key: string | null; active: boolean; onChange: () => void };

type Entry = {
  cards: WorkboardCard[];
  cardsRevision: ReturnType<typeof normalizeWorkboardChange>;
  stale: boolean;
  load: object | null;
  pending: boolean;
  retry: WorkboardReadRetry;
  consumers: Set<Consumer>;
};

export function createWorkboardSessionCardQueries(
  host: ControlUiHost,
): WorkboardSessionCardQueries {
  const entries = new Map<string, Entry>();
  const hasActiveConsumer = (entry: Entry) =>
    [...entry.consumers].some((consumer) => consumer.active);
  let access: WorkboardReadAccess = workboardReadAccess(host.connection);
  // A refused read stays stopped until the connection's read access changes.
  let refusedAccess: WorkboardReadAccess = null;
  function retire(entry: Entry) {
    entry.load = null;
    entry.pending = false;
    entry.retry.reset();
  }
  async function refresh(key: string, entry: Entry) {
    if (entries.get(key) !== entry) {
      return;
    }
    if (!hasActiveConsumer(entry)) {
      entry.stale = true;
      return;
    }
    if (!access || access === refusedAccess || entry.retry.pending) {
      entry.stale = true;
      return;
    }
    if (entry.load) {
      entry.pending = true;
      return;
    }
    const token = {};
    entry.load = token;
    try {
      do {
        if (!hasActiveConsumer(entry)) {
          entry.stale = true;
          return;
        }
        entry.pending = false;
        entry.stale = false;
        const revision = entry.cardsRevision;
        const payload = await host.request("workboard.cards.list", {
          sessionKey: key,
          ...(revision ? { sinceRevision: { ...revision, sessionKey: key } } : {}),
        });
        if (entry.load !== token) {
          return;
        }
        if (!isRecord(payload) || (payload.unchanged !== true && !Array.isArray(payload.cards))) {
          throw new Error("Invalid Workboard session response");
        }
        if (payload.unchanged !== true) {
          const page = normalizeCardsPayload(payload);
          const nextCards = page.cards;
          let after = page.nextCursor;
          while (after) {
            if (!hasActiveConsumer(entry)) {
              entry.stale = true;
              return;
            }
            const nextPayload = await host.request("workboard.cards.list", {
              sessionKey: key,
              after,
            });
            if (entry.load !== token) {
              return;
            }
            if (!isRecord(nextPayload) || !Array.isArray(nextPayload.cards)) {
              throw new Error("Invalid Workboard session response");
            }
            const next = normalizeCardsPayload(nextPayload);
            nextCards.push(...next.cards);
            after = next.nextCursor;
          }
          entry.cards = nextCards;
        }
        const receipt = isRecord(payload.revision) ? payload.revision : {};
        entry.cardsRevision = normalizeWorkboardChange({
          epoch: receipt.epoch,
          revision: receipt.revision,
        });
        entry.retry.reset();
        for (const consumer of entry.consumers) {
          consumer.onChange();
        }
      } while (entry.pending);
    } catch (error) {
      if (entry.load !== token) {
        return;
      }
      if (isWorkboardReadRefused(error, "workboard.cards.list")) {
        refusedAccess = access;
        entry.retry.reset();
      } else if (!hasActiveConsumer(entry)) {
        entry.stale = true;
      } else {
        entry.retry.schedule(() => void refresh(key, entry));
      }
    } finally {
      if (entry.load === token) {
        entry.load = null;
      }
    }
  }
  const stopEvents = host.onEvent(WORKBOARD_CHANGED_EVENT, (payload) => {
    const change = normalizeWorkboardChange(payload);
    for (const [key, entry] of entries) {
      if (
        change &&
        entry.cardsRevision?.epoch === change.epoch &&
        entry.cardsRevision.revision === change.cardsRevision
      ) {
        continue;
      }
      void refresh(key, entry);
    }
  });
  const stopHost = host.subscribe(() => {
    const next = workboardReadAccess(host.connection);
    if (next === access) {
      return;
    }
    if (next !== refusedAccess) {
      refusedAccess = null;
    }
    access = next;
    for (const [key, entry] of entries) {
      retire(entry);
      entry.cards = [];
      entry.cardsRevision = null;
      entry.stale = true;
      for (const consumer of entry.consumers) {
        consumer.onChange();
      }
      void refresh(key, entry);
    }
  });
  return {
    observe(onChange) {
      const consumer: Consumer = { key: null, active: false, onChange };
      function detach() {
        const key = consumer.key;
        const entry = key ? entries.get(key) : undefined;
        if (key && entry) {
          entry.consumers.delete(consumer);
          if (!entry.consumers.size) {
            retire(entry);
            entries.delete(key);
          }
        }
        consumer.key = null;
        consumer.active = false;
      }
      return {
        cards: () => (consumer.key ? (entries.get(consumer.key)?.cards ?? []) : []),
        sync(sessionKey, active) {
          const normalized = host.sessions.normalizeKey(sessionKey);
          const key =
            normalized && normalized !== "global" && normalized !== "unknown" ? normalized : null;
          if (key !== consumer.key) {
            detach();
            if (key) {
              let entry = entries.get(key);
              if (!entry) {
                entry = {
                  cards: [],
                  cardsRevision: null,
                  stale: true,
                  load: null,
                  pending: false,
                  retry: new WorkboardReadRetry(),
                  consumers: new Set(),
                };
                entries.set(key, entry);
              }
              entry.consumers.add(consumer);
              consumer.key = key;
            }
          }
          consumer.active = Boolean(key) && active;
          const entry = key ? entries.get(key) : undefined;
          if (key && entry && consumer.active && entry.stale) {
            void refresh(key, entry);
          }
        },
        dispose: detach,
      };
    },
    dispose() {
      stopEvents();
      stopHost();
      for (const entry of entries.values()) {
        retire(entry);
        entry.consumers.clear();
      }
      entries.clear();
    },
  };
}
