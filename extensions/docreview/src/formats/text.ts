import { findOccurrences } from "../domain/anchors.js";
import type { TextRange } from "../domain/model.js";
import { DocReviewError } from "../errors.js";

/** One accepted change: a range or a quote plus the text that replaces it. */
export type TextEdit = {
  id: string;
  replacement: string;
  range?: TextRange;
  quote?: string;
};

export type SkippedEdit = { id: string; reason: string };

export type ApplyTextEditsResult = {
  text: string;
  applied: string[];
  skipped: SkippedEdit[];
};

function rangeFromQuote(source: string, quote: string): TextRange | undefined {
  const hits = findOccurrences(source, quote);
  if (hits.length !== 1) {
    return undefined;
  }
  const start = hits[0];
  if (start === undefined) {
    return undefined;
  }
  return { start, end: start + quote.length };
}

/**
 * Applies the changes in descending order so that earlier offsets stay valid. Overlapping
 * changes are reported as skipped, never silently merged.
 */
export function applyTextEdits(source: string, edits: readonly TextEdit[]): ApplyTextEditsResult {
  const skipped: SkippedEdit[] = [];
  const located: { id: string; start: number; end: number; replacement: string }[] = [];
  for (const edit of edits) {
    const range =
      edit.range ?? (edit.quote === undefined ? undefined : rangeFromQuote(source, edit.quote));
    if (!range) {
      skipped.push({
        id: edit.id,
        reason:
          edit.quote === undefined
            ? "the change has neither a range nor a quote"
            : "the quoted text was not found exactly once in the document",
      });
      continue;
    }
    if (range.start < 0 || range.end > source.length || range.end < range.start) {
      skipped.push({ id: edit.id, reason: "the recorded range is outside the document" });
      continue;
    }
    if (typeof edit.replacement !== "string") {
      throw new DocReviewError("invalid-input", `the change ${edit.id} has no replacement text`);
    }
    located.push({
      id: edit.id,
      start: range.start,
      end: range.end,
      replacement: edit.replacement,
    });
  }
  located.sort((a, b) => a.start - b.start || a.end - b.end);
  const kept: typeof located = [];
  let cursor = -1;
  for (const change of located) {
    if (change.start < cursor) {
      skipped.push({ id: change.id, reason: "the change overlaps an earlier change" });
      continue;
    }
    kept.push(change);
    cursor = Math.max(cursor, change.end);
  }
  let text = source;
  const applied: string[] = [];
  for (const change of kept.toReversed()) {
    text = `${text.slice(0, change.start)}${change.replacement}${text.slice(change.end)}`;
    applied.push(change.id);
  }
  applied.reverse();
  return { text, applied, skipped };
}

export type UnifiedDiff = {
  patch: string;
  added: number;
  removed: number;
  hunks: number;
  /** Set when the inputs were too large for a line-by-line comparison. */
  coarse?: string;
};

const MAX_DIFF_LINES = 4_000;

function splitLines(value: string): string[] {
  return value.split("\n");
}

type Op = { kind: "same" | "add" | "remove"; line: string };

function lineOps(before: readonly string[], after: readonly string[]): Op[] {
  const n = before.length;
  const m = after.length;
  const table: number[][] = Array.from({ length: n + 1 }, () =>
    Array.from({ length: m + 1 }, () => 0),
  );
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = table[i];
    const next = table[i + 1];
    if (!row || !next) {
      continue;
    }
    for (let j = m - 1; j >= 0; j -= 1) {
      const diagonal = next[j + 1] ?? 0;
      const down = next[j] ?? 0;
      const right = row[j + 1] ?? 0;
      row[j] = before[i] === after[j] ? diagonal + 1 : Math.max(down, right);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ kind: "same", line: before[i] ?? "" });
      i += 1;
      j += 1;
      continue;
    }
    const down = table[i + 1]?.[j] ?? 0;
    const right = table[i]?.[j + 1] ?? 0;
    if (down >= right) {
      ops.push({ kind: "remove", line: before[i] ?? "" });
      i += 1;
    } else {
      ops.push({ kind: "add", line: after[j] ?? "" });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: "remove", line: before[i] ?? "" });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: "add", line: after[j] ?? "" });
    j += 1;
  }
  return ops;
}

/** A readable diff for the revision record and the report. */
export function unifiedDiff(
  before: string,
  after: string,
  options: { context?: number; fromFile?: string; toFile?: string } = {},
): UnifiedDiff {
  const context = options.context ?? 3;
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  if (beforeLines.length + afterLines.length > MAX_DIFF_LINES) {
    return {
      patch: "",
      added: 0,
      removed: 0,
      hunks: 0,
      coarse: `document too large for a line diff (${beforeLines.length} -> ${afterLines.length} lines)`,
    };
  }
  const ops = lineOps(beforeLines, afterLines);
  let added = 0;
  let removed = 0;
  const changed: number[] = [];
  ops.forEach((op, index) => {
    if (op.kind === "add") {
      added += 1;
    } else if (op.kind === "remove") {
      removed += 1;
    }
    if (op.kind !== "same") {
      changed.push(index);
    }
  });
  if (changed.length === 0) {
    return { patch: "", added: 0, removed: 0, hunks: 0 };
  }
  const ranges: { start: number; end: number }[] = [];
  for (const index of changed) {
    const last = ranges[ranges.length - 1];
    if (last && index - last.end <= context * 2) {
      last.end = index;
      continue;
    }
    ranges.push({ start: index, end: index });
  }
  const header = [`--- ${options.fromFile ?? "before"}`, `+++ ${options.toFile ?? "after"}`];
  const body: string[] = [];
  for (const range of ranges) {
    const from = Math.max(0, range.start - context);
    const to = Math.min(ops.length - 1, range.end + context);
    let lineCountBefore = 0;
    let lineCountAfter = 0;
    for (const op of ops.slice(0, from)) {
      if (op.kind !== "add") {
        lineCountBefore += 1;
      }
      if (op.kind !== "remove") {
        lineCountAfter += 1;
      }
    }
    const beforeStart = lineCountBefore + 1;
    const afterStart = lineCountAfter + 1;
    const slice = ops.slice(from, to + 1);
    let beforeCount = 0;
    let afterCount = 0;
    for (const op of slice) {
      if (op.kind !== "add") {
        beforeCount += 1;
      }
      if (op.kind !== "remove") {
        afterCount += 1;
      }
    }
    body.push(`@@ -${beforeStart},${beforeCount} +${afterStart},${afterCount} @@`);
    for (const op of slice) {
      const prefix = op.kind === "add" ? "+" : op.kind === "remove" ? "-" : " ";
      body.push(`${prefix}${op.line}`);
    }
  }
  return {
    patch: [...header, ...body].join("\n"),
    added,
    removed,
    hunks: ranges.length,
  };
}

/** One block of a revision comparison: unchanged lines, or one change with its index. */
export type ChangeBlock =
  | { kind: "same"; lines: string[] }
  | { kind: "change"; index: number; removed: string[]; added: string[] };

/**
 * The comparison the reviewer sees after "Einarbeiten": consecutive removed and added lines
 * form one change, numbered in order. `undefined` when the texts are too large to compare.
 */
export function changeBlocks(before: string, after: string): ChangeBlock[] | undefined {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  if (beforeLines.length + afterLines.length > MAX_DIFF_LINES) {
    return undefined;
  }
  const blocks: ChangeBlock[] = [];
  let index = 0;
  for (const op of lineOps(beforeLines, afterLines)) {
    const last = blocks.at(-1);
    if (op.kind === "same") {
      if (last?.kind === "same") {
        last.lines.push(op.line);
      } else {
        blocks.push({ kind: "same", lines: [op.line] });
      }
      continue;
    }
    let change = last?.kind === "change" ? last : undefined;
    if (!change) {
      change = { kind: "change", index, removed: [], added: [] };
      index += 1;
      blocks.push(change);
    }
    (op.kind === "remove" ? change.removed : change.added).push(op.line);
  }
  return blocks;
}

/** The text with the named changes taken back (their removed lines restored). */
export function revertChanges(
  blocks: readonly ChangeBlock[],
  indexes: ReadonlySet<number>,
): string {
  const lines: string[] = [];
  for (const block of blocks) {
    if (block.kind === "same") {
      lines.push(...block.lines);
    } else {
      lines.push(...(indexes.has(block.index) ? block.removed : block.added));
    }
  }
  return lines.join("\n");
}
