import { describe, expect, it } from "vitest";
import { DocReviewError } from "../errors.js";
import { applyTextEdits, unifiedDiff } from "./text.js";

describe("text write-back", () => {
  const source = "Zeile eins\nDer Vertrag endet im Maerz.\nZeile drei\n";

  it("applies edits by range and by quote and keeps the order stable", () => {
    const result = applyTextEdits(source, [
      { id: "a", quote: "Der Vertrag endet im Maerz.", replacement: "Der Vertrag endet am 31.12." },
      { id: "b", range: { start: 0, end: 10 }, replacement: "Kapitel 1" },
    ]);
    expect(result.applied).toEqual(["b", "a"]);
    expect(result.text).toBe("Kapitel 1\nDer Vertrag endet am 31.12.\nZeile drei\n");
    expect(result.skipped).toEqual([]);
  });

  it("skips overlapping and unresolvable edits instead of mangling the text", () => {
    const result = applyTextEdits(source, [
      { id: "a", range: { start: 0, end: 10 }, replacement: "A" },
      { id: "b", range: { start: 5, end: 15 }, replacement: "B" },
      { id: "c", quote: "gibt es nicht", replacement: "C" },
      { id: "d", quote: "Zeile", replacement: "D" },
    ]);
    expect(result.applied).toEqual(["a"]);
    expect(result.text.startsWith("A")).toBe(true);
    const reasons = new Map(result.skipped.map((entry) => [entry.id, entry.reason]));
    expect([...reasons.keys()].toSorted()).toEqual(["b", "c", "d"]);
    expect(reasons.get("b")).toMatch(/overlaps/);
    expect(reasons.get("c")).toMatch(/exactly once/);
    expect(reasons.get("d")).toMatch(/exactly once/);
  });

  it("refuses an out-of-range edit", () => {
    const result = applyTextEdits(source, [
      { id: "a", range: { start: 0, end: 9999 }, replacement: "X" },
    ]);
    expect(result.applied).toEqual([]);
    expect(result.skipped[0]?.reason).toMatch(/outside the document/);
  });

  it("refuses a change without replacement text", () => {
    expect(() =>
      applyTextEdits(source, [
        { id: "a", range: { start: 0, end: 3 }, replacement: undefined as never },
      ]),
    ).toThrow(DocReviewError);
  });
});

describe("unified diff", () => {
  it("renders hunks with counts", () => {
    const diff = unifiedDiff("a\nb\nc\n", "a\nB\nc\n", {
      fromFile: "before.md",
      toFile: "after.md",
    });
    expect(diff.patch).toContain("--- before.md");
    expect(diff.patch).toContain("+++ after.md");
    expect(diff.patch).toContain("-b");
    expect(diff.patch).toContain("+B");
    expect(diff.hunks).toBe(1);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
  });

  it("reports an unchanged document as empty", () => {
    expect(unifiedDiff("same\n", "same\n")).toEqual({
      patch: "",
      added: 0,
      removed: 0,
      hunks: 0,
    });
  });

  it("counts only changed lines, not the document size", () => {
    const diff = unifiedDiff("eins\nzwei\ndrei\n", "eins\nzwei geaendert\ndrei\nvier\n");
    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(1);
    expect(diff.hunks).toBe(1);
  });

  it("counts two separated hunks independently", () => {
    const before = Array.from({ length: 40 }, (_, index) => `Zeile ${index}`).join("\n");
    const after = before
      .replace("Zeile 2", "Zeile zwei")
      .replace("Zeile 35", "Zeile fuenfunddreissig");
    const diff = unifiedDiff(before, after);
    expect(diff.hunks).toBe(2);
    const headers = diff.patch.split("\n").filter((line) => line.startsWith("@@"));
    expect(headers).toHaveLength(2);
    expect(headers[0]).toContain("-1,6 +1,6");
    expect(headers[1]).toContain("-33,7 +33,7");
  });
});
