import { describe, expect, it } from "vitest";
import { AgentsSchema } from "./zod-schema.agents.js";
import { OpenClawSchema } from "./zod-schema.js";

const base = {
  ownership: "explicit" as const,
  teams: [
    { id: "haus", label: "Haus", order: 0 },
    { id: "entwicklung", label: "Entwicklung", order: 1, parent: "haus" },
  ],
  entries: {
    main: { team: "haus" },
    entwickler: { team: "entwicklung", picker: { hidden: true } },
    worker: { picker: {} },
  },
};

describe("agent teams schema", () => {
  it("accepts strict teams, team membership, and picker.hidden", () => {
    const parsed = AgentsSchema.parse(base);
    expect(parsed?.teams).toEqual([
      { id: "haus", label: "Haus", order: 0 },
      { id: "entwicklung", label: "Entwicklung", order: 1, parent: "haus" },
    ]);
    expect(parsed?.entries?.entwickler).toMatchObject({
      team: "entwicklung",
      picker: { hidden: true },
    });
    expect(parsed?.entries?.worker).toMatchObject({ picker: {} });
  });

  it("accepts configs without the new optional keys unchanged", () => {
    const legacy = { entries: { main: {} } };
    const parsed = AgentsSchema.parse(legacy);
    expect(parsed).toEqual(legacy);
    expect(parsed?.teams).toBeUndefined();
    expect(parsed?.entries?.main?.team).toBeUndefined();
    expect(parsed?.entries?.main?.picker).toBeUndefined();
  });

  it("accepts optional icon, trims labels, and allows an empty teams list", () => {
    const parsed = AgentsSchema.parse({
      entries: { main: {} },
      teams: [{ id: "ops", label: "  Operations  ", icon: "🛠️" }],
    });
    expect(parsed?.teams).toEqual([{ id: "ops", label: "Operations", icon: "🛠️" }]);
    expect(AgentsSchema.parse({ entries: { main: {} }, teams: [] })?.teams).toEqual([]);
  });

  it("rejects duplicate team ids", () => {
    const result = AgentsSchema.safeParse({
      entries: { main: {} },
      teams: [
        { id: "ops", label: "Ops" },
        { id: "ops", label: "Other" },
      ],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map(({ message }) => message)).toEqual(
        expect.arrayContaining([expect.stringContaining('duplicate team id "ops"')]),
      );
    }
  });

  it.each([
    ["unknown parent", [{ id: "a", label: "A", parent: "missing" }], /unknown parent team/],
    ["self parent", [{ id: "a", label: "A", parent: "a" }], /own parent/],
    [
      "three levels",
      [
        { id: "a", label: "A" },
        { id: "b", label: "B", parent: "a" },
        { id: "c", label: "C", parent: "b" },
      ],
      /maximum of two levels/,
    ],
    [
      "cycle",
      [
        { id: "a", label: "A", parent: "b" },
        { id: "b", label: "B", parent: "a" },
      ],
      /cyclic parent reference/,
    ],
  ])("rejects invalid team hierarchy: %s", (_label, teams, message) => {
    const result = AgentsSchema.safeParse({ entries: { main: {} }, teams });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map(({ message: text }) => text)).toEqual(
        expect.arrayContaining([expect.stringMatching(message)]),
      );
    }
  });

  it("rejects an unknown team reference from an agent", () => {
    const result = AgentsSchema.safeParse({
      entries: { main: { team: "missing" } },
      teams: [{ id: "ops", label: "Ops" }],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["entries", "main", "team"],
            message: 'agent "main" references unknown team "missing"',
          }),
        ]),
      );
    }
  });

  it("rejects a team reference without configured teams", () => {
    expect(AgentsSchema.safeParse({ entries: { main: { team: "ops" } } }).success).toBe(false);
  });

  it.each([
    ["team type", { entries: { main: { team: 7 } } }],
    ["picker type", { entries: { main: { picker: true } } }],
    ["picker.hidden type", { entries: { main: { picker: { hidden: "yes" } } } }],
    ["unknown picker key", { entries: { main: { picker: { hidden: true, extra: 1 } } } }],
    ["unknown team key", { entries: { main: {} }, teams: [{ id: "ops", label: "Ops", extra: 1 }] }],
    ["team id format", { entries: { main: {} }, teams: [{ id: "Ops Team", label: "Ops" }] }],
    ["team label empty", { entries: { main: {} }, teams: [{ id: "ops", label: "  " }] }],
    [
      "team order negative",
      { entries: { main: {} }, teams: [{ id: "ops", label: "Ops", order: -1 }] },
    ],
    [
      "team order fraction",
      { entries: { main: {} }, teams: [{ id: "ops", label: "Ops", order: 1.5 }] },
    ],
  ])("rejects strict type violation: %s", (_label, config) => {
    expect(AgentsSchema.safeParse(config).success).toBe(false);
  });

  it("is part of the full OpenClaw config schema and reaches config validation", () => {
    const result = OpenClawSchema.safeParse({
      agents: base,
    });
    expect(result.success).toBe(true);
    const invalid = OpenClawSchema.safeParse({
      agents: { ...base, entries: { main: { team: "missing" } } },
    });
    expect(invalid.success).toBe(false);
  });
});
