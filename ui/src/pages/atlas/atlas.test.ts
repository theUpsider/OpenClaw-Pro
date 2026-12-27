import { expect, it } from "vitest";
import { connections, parameters, readPage } from "./atlas-data.ts";
import { createAtlas, type Snapshot } from "./atlas-owner.ts";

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
  const pending = Promise.withResolvers<unknown>();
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
