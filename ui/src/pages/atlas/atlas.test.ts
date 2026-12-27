import { matchControlUiCatalogSharePath } from "@openclaw/session-url-contract";
import { expect, it } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { connections, parameters, readPage } from "./atlas-data.ts";
import {
  atlasTarget,
  createAtlas,
  matchesAtlasTarget,
  type Snapshot,
  type AtlasScope,
} from "./atlas-owner.ts";

it("keeps decisions, external waits and unverified results distinct even for equal titles", () => {
  const cards = [
    {
      id: "a",
      title: "Example",
      status: "blocked",
      labels: ["Decision"],
      metadata: { links: [{ type: "parent", targetCardId: "b" }] },
    },
    {
      id: "b",
      title: "Example",
      status: "blocked",
      metadata: { automation: { askKind: "external" } },
    },
    { id: "c", title: "Example", status: "review", metadata: { automation: { askKind: "input" } } },
    {
      id: "d",
      title: "Example",
      status: "blocked",
      labels: ["decision"],
      metadata: { archivedAt: 100 },
    },
    {
      id: "e",
      title: "Example",
      status: "running",
      metadata: { proof: [{ status: "failed", createdAt: 20 }] },
    },
    { id: "f", title: "Example", status: "todo", metadata: { automation: { askKind: "input" } } },
    { id: "z", title: "Example", status: "invalid" },
  ];
  const result = readPage("cards", { cards, boards: [] }, "/ui", "sample");
  expect(result.rejected).toBe(1);
  expect(result.entries.map((row) => row.notice)).toEqual([
    "decision",
    "external",
    "review",
    undefined,
    "incident",
    "input",
  ]);
  const graph = connections(result.entries);
  expect(graph.around.get("cards:b")).toContainEqual({
    from: "cards:a",
    to: "cards:b",
    relation: "needs",
  });
  expect(graph.around.get("cards:c")).toEqual([
    { from: "boards:default", to: "cards:c", relation: "contains" },
  ]);
});

it("uses the compact job shape and never promotes content or supplied URLs into links", () => {
  const result = readPage(
    "jobs",
    {
      jobs: [
        {
          id: "job&x",
          name: "Test index",
          enabled: true,
          lastRunStatus: "error",
          lastRunAtMs: 51,
          lastRunError: "not for display",
        },
      ],
      hasMore: true,
      nextOffset: 1,
    },
    "/ui",
    "sample",
  );
  expect(result.entries[0]).toMatchObject({
    notice: "incident",
    href: "/ui/automations?job=job%26x",
    updated: 51,
  });
  expect(JSON.stringify(result)).not.toContain("not for display");
  expect(parameters("jobs", result.next)).toMatchObject({
    compact: true,
    offset: 1,
    includeDeliveryPreviews: false,
  });
  const data = readPage(
    "cards",
    {
      boards: [],
      cards: [
        {
          id: "a",
          title: "Review",
          status: "review",
          sourceUrl: "https://example.invalid",
          notes: "not for display",
          metadata: {
            reviewRequests: [{ documentId: "d", link: "https://example.invalid", status: "open" }],
          },
        },
      ],
    },
    "/ui",
    "sample",
  );
  expect(data.entries[0]?.href).toBe("/ui/workboard/default?p.cardId=a");
  expect(JSON.stringify(data)).not.toMatch(/example.invalid|not for display/);
  expect(data.entries[0]?.edges).toContainEqual({
    from: "cards:a",
    to: "documents:d",
    relation: "requests",
  });
});

it("does not resurrect a stale read after refusal or retirement", async () => {
  const pending = createDeferred<unknown>();
  const responses = [
    pending.promise,
    Promise.resolve({ projects: [{ id: "a", displayName: "New" }] }),
    Promise.resolve({}),
  ];
  const seen: Snapshot[] = [];
  const owner = createAtlas(
    {
      base: "",
      fallback: "test",
      admin: false,
      agent: null,
      allowed: ["projects"],
      request: () => responses.shift() ?? Promise.reject(new Error("unexpected")),
    },
    (v) => seen.push(v),
  );
  const first = owner.load("projects");
  await owner.load("projects");
  expect(seen.at(-1)?.feeds.projects?.entries[0]?.title).toBe("New");
  await owner.load("projects");
  expect(seen.at(-1)?.feeds.projects).toMatchObject({ status: "failed", entries: [] });
  const count = seen.length;
  pending.resolve({ projects: [{ id: "old", displayName: "Old" }] });
  await first;
  expect(seen).toHaveLength(count);
  owner.stop();
  await owner.load("projects");
  expect(seen).toHaveLength(count);
});

it("rejects a repeated Workboard cursor even with a different wire field order", () => {
  const cursor = { id: "z", position: 2, createdAt: 56 };
  expect(() =>
    readPage(
      "cards",
      { boards: [], cards: [], nextCursor: { position: 2, createdAt: 56, id: "z" } },
      "",
      "sample",
      cursor,
    ),
  ).toThrow("Repeated cursor");
});

it("maps exact board IDs and structured labels without using titles or overriding privacy", () => {
  const boards = [
    "arbeit",
    "work",
    "ops",
    "privat",
    "private",
    "experimente",
    "experiments",
    "default",
    "other-work",
  ];
  const cards = [
    ["default", "research"],
    ["default", "Promotion"],
    ["default", "misc"],
    ["private", "research"],
    ["arbeit", "private"],
    ["ops", "promotion"],
  ].map(([boardId, tag], i) => ({
    id: String(i),
    title: "Research SMS",
    status: "todo",
    labels: [tag],
    metadata: { automation: { boardId } },
  }));
  const { entries } = readPage(
    "cards",
    { boards: boards.map((id) => ({ id, name: "Research" })), cards },
    "",
    "lab",
  );
  expect(entries.map((row) => row.preset?.place)).toEqual([
    "work",
    "work",
    "operations",
    "private",
    "private",
    "experiments",
    "experiments",
    undefined,
    undefined,
    "research",
    "research",
    undefined,
    "private",
    "private",
    "operations",
  ]);
  expect(entries.at(-6)).toMatchObject({
    mixed: true,
    preset: { via: "label", value: "research" },
  });
});

it("searches archived titles separately and excludes SMS channels even when the key is neutral", async () => {
  const seen: Snapshot[] = [];
  const owner = createAtlas(
    {
      base: "",
      agent: "lab",
      fallback: "lab",
      allowed: ["sessions"],
      admin: false,
      request: async (method, params) => {
        expect(method).toBe("sessions.list");
        expect(params).toMatchObject({
          agentId: "lab",
          search: "SMS",
          searchTitlesOnly: true,
          archived: "all",
          includeLastMessage: false,
        });
        return {
          sessions: [
            { channel: "sms" },
            { lastChannel: "SMS" },
            { origin: { surface: "sms" } },
            { origin: { provider: "sms" } },
            { deliveryContext: { channel: "sms" } },
            { key: "agent:lab:sms:demo" },
            { label: "SMS · Study" },
          ].map((details, i) =>
            Object.assign({ key: "agent:lab:dashboard:" + i, label: "SMS" }, details),
          ),
        };
      },
    },
    (value) => seen.push(value),
  );
  await owner.searchStudy("SMS");
  expect(seen.at(-1)?.feeds.study?.entries.map((row) => row.title)).toEqual(["SMS · Study"]);
  expect(seen.at(-1)?.saved.bindings).toEqual({});
  expect(seen.at(-1)?.feeds.sessions).toBeUndefined();
  owner.stop();
});

it("bounds a scan per click, then continues beyond 600 cards", async () => {
  let calls = 0;
  const seen: Snapshot[] = [];
  const owner = createAtlas(
    {
      base: "",
      agent: null,
      fallback: "lab",
      allowed: ["cards"],
      admin: false,
      request: async () => {
        const n = ++calls;
        return {
          boards: [],
          cards: Array.from({ length: 100 }, (_, i) => ({
            id: n + "-" + i,
            title: "Example",
            status: "blocked",
            labels: ["decision"],
            metadata: { archivedAt: n === 7 && i === 99 ? undefined : 1 },
          })),
          nextCursor: n < 7 ? { id: String(n), position: 100 * n, createdAt: 1 } : null,
        };
      },
    },
    (value) => seen.push(value),
  );
  await owner.load("cards");
  expect(calls).toBe(1);
  await owner.extendCards();
  expect(calls).toBe(6);
  expect(seen.at(-1)?.feeds.cards?.entries.filter((row) => row.notice)).toHaveLength(0);
  await owner.extendCards();
  expect(calls).toBe(7);
  expect(seen.at(-1)?.feeds.cards?.entries.at(-1)?.notice).toBe("decision");
  expect(seen.at(-1)?.feeds.cards?.next).toBeUndefined();
  owner.stop();
});

it("never treats the Atlas route as a catalog share", () => {
  expect(matchControlUiCatalogSharePath({ pathname: "/atlas/0123456789ab" })).toBeFalsy();
});

function syntheticAtlas(request: AtlasScope["request"]) {
  let snapshot: Snapshot = { saved: { bindings: {} }, feeds: {}, local: false };
  const owner = createAtlas(
    {
      base: "",
      agent: null,
      fallback: "lab",
      admin: false,
      allowed: ["cards", "sessions"],
      request,
    },
    (next) => {
      snapshot = next;
    },
  );
  function first(source: "cards" | "sessions") {
    const row = snapshot.feeds[source]?.entries[0];
    if (!row) {
      throw new Error("Missing test row");
    }
    return row;
  }
  return { owner, read: () => snapshot, first };
}

it("invalidates trail and replay targets, mappings and resume across a privacy or thread boundary without storage", async () => {
  const card = { id: "c", title: "Initial", status: "todo", labels: ["research"] };
  const thread = { key: "agent:lab:dashboard:study", label: "Study", sessionId: "first" };
  const { owner, read, first } = syntheticAtlas(async () => ({
    cards: [card],
    boards: [],
    sessions: [thread],
  }));
  for (const source of ["cards", "sessions"] as const) {
    await owner.load(source);
    const original = first(source);
    owner.remember(original.token);
    owner.assign(original.token, "work");
    const target = atlasTarget(original, read().saved.bindings);
    const before = new Map([[original.key, original]]);
    expect(matchesAtlasTarget(target, before, read().saved.bindings)).toBe(true);
    expect(matchesAtlasTarget(target, before, { [original.token]: "private" })).toBe(false);
    if (source === "cards") {
      card.labels = ["private"];
    } else {
      thread.sessionId = "second";
    }
    await owner.load(source);
    const replacement = first(source);
    const after = new Map([[replacement.key, replacement]]);
    expect(matchesAtlasTarget(target, after, read().saved.bindings)).toBe(false);
    expect(read().saved.bindings[replacement.token]).toBeUndefined();
    expect(read().saved.last).not.toBe(replacement.token);
  }
  owner.stop();
});

it("uses the freshest thread for both views and the checkpoint regardless of response order", async () => {
  for (const latest of ["sessions", "study"]) {
    const delayed = createDeferred<unknown>();
    const row = { key: "agent:lab:dashboard:study", sessionId: "same" };
    const active = { ...row, updatedAt: 10, label: "SMS earlier" };
    const archived = {
      ...row,
      updatedAt: 12,
      label: "SMS current",
      archived: true,
      status: "done",
    };
    const { owner, read, first } = syntheticAtlas(async (_, params) =>
      "search" in params ? { sessions: [latest === "study" ? archived : active] } : delayed.promise,
    );
    const pending = owner.load("sessions");
    await owner.searchStudy("SMS");
    delayed.resolve({ sessions: [latest === "sessions" ? archived : active] });
    await pending;
    const current = first("sessions");
    expect(current).toMatchObject({ title: "SMS current", state: "archived" });
    expect(read().feeds.study?.entries).toEqual([current]);
    owner.confirm();
    expect(read().saved.baseline?.items).toEqual({ [current.token]: current.fingerprint });
    owner.stop();
  }
});

it("re-reads conflicting session identities or unorderable versions without exposing either choice", async () => {
  const row = {
    key: "agent:lab:dashboard:study",
    label: "SMS initial",
    sessionId: "a",
    updatedAt: 1,
  };
  for (const sessionId of ["a", "b"]) {
    const responses = [[row], [{ ...row, sessionId, label: "SMS conflict" }], []];
    const { owner, read } = syntheticAtlas(async () => ({ sessions: responses.shift() }));
    await owner.load("sessions");
    await owner.searchStudy("SMS");
    expect(responses).toHaveLength(0);
    expect(read().feeds.study).toBeUndefined();
    expect(read().feeds.sessions).toMatchObject({ status: "ready", entries: [] });
    owner.stop();
  }
});
