import { expect, it } from "vitest";
import { cardMark, linkDistances } from "./atlas-space-model.ts";

it("keeps decisions, reviews, external waits and problems distinct from ordinary cards", () => {
  expect(cardMark({ decision: true, notice: "blocked" })).toBe("decision");
  expect(cardMark({ decision: false })).toBe("plain");
  for (const notice of ["input", "review", "external"]) {
    expect(cardMark({ decision: false, notice })).toBe(notice);
  }
  for (const notice of ["blocked", "incident"]) {
    expect(cardMark({ decision: false, notice })).toBe("alert");
  }
});
it("counts the shortest explicit path without inventing steps between nearby cards", () => {
  const graph = new Map([
    ["a", [{ otherId: "b" }, { otherId: "c" }]],
    ["b", [{ otherId: "a" }, { otherId: "c" }, { otherId: "d" }]],
    ["c", [{ otherId: "b" }, { otherId: "a" }]],
    ["d", [{ otherId: "b" }]],
    ["nearby", []],
  ]);
  const fromA = linkDistances("a", graph);
  expect(fromA.get("a")).toBe(0);
  expect(fromA.get("c")).toBe(1);
  expect(fromA.get("d")).toBe(2);
  expect(linkDistances("d", graph).get("a")).toBe(2);
  expect(fromA.has("nearby")).toBe(false);
});
