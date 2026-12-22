import type { PdfContent } from "./pdf.js";

export type PdfSpan = {
  start: number;
  end: number;
  left: number;
  top: number;
  angle: number;
  size: number;
  width: number;
  family: string;
};

/**
 * After runs were skipped, how far past their length the next run may look for its place.
 * Without skipped runs nothing is searched: a run either fits at the cursor or is dropped,
 * so no selection is ever placed on a guessed occurrence.
 */
const RESYNC_TOLERANCE = 4;

// PDFium reports a line-end hyphen as U+FFFE (or a soft hyphen), pdf.js as "-".
const HYPHENS = new Set(["-", "\u00ad", "\ufffe", "\u2010", "\u2011", "\u0002"]);

function sameChar(left: string, right: string): boolean {
  return left === right || (HYPHENS.has(left) && HYPHENS.has(right));
}

/** True when `run` occurs in `text` at `at`, counting the hyphen variants as equal. */
export function matchAt(text: string, run: string, at: number): boolean {
  if (at + run.length > text.length) {
    return false;
  }
  for (let index = 0; index < run.length; index++) {
    if (!sameChar(text[at + index]!, run[index]!)) {
      return false;
    }
  }
  return true;
}

function findNear(text: string, run: string, from: number, until: number): number {
  for (let at = from; at <= Math.min(until, text.length - run.length); at++) {
    if (matchAt(text, run, at)) {
      return at;
    }
  }
  return -1;
}

/**
 * The single place of a run within the window after skipped text. Two candidates mean the
 * run may belong inside the skipped text or after it: it is dropped instead of guessed.
 */
function findOnlyNear(text: string, run: string, from: number, until: number): number {
  const first = findNear(text, run, from, until);
  if (first < 0) {
    return -1;
  }
  return findNear(text, run, first + 1, until) < 0 ? first : -1;
}

let worker: Promise<void> | undefined;

/**
 * pdf.js runs its parser through a "fake worker" in Node and loads it from a file next to
 * its own module. A bundled plugin has no such file, so every page came back without a
 * text layer. Importing the worker module here makes the bundler ship it and hands it to
 * pdf.js through the global it checks first.
 */
export function ensurePdfWorker(): Promise<void> {
  worker ??= import("pdfjs-dist/legacy/build/pdf.worker.mjs").then((module) => {
    const scope = globalThis as { pdfjsWorker?: unknown };
    scope.pdfjsWorker ??= module;
  });
  return worker;
}

export async function pdfLayer(
  bytes: Uint8Array,
  number: number,
  content: PdfContent,
): Promise<PdfSpan[]> {
  const start = content.starts[number - 1]!;
  const next = content.starts[number];
  const text = content.text.slice(start, next === undefined ? undefined : next - 2);
  if (!text.trim()) {
    return [];
  }
  const { getDocument, Util } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  await ensurePdfWorker();
  const task = getDocument({
    data: new Uint8Array(bytes),
    useWorkerFetch: false,
    useWasm: false,
    disableFontFace: true,
    verbosity: 0,
  });
  try {
    const page = await (await task.promise).getPage(number);
    const viewport = page.getViewport({ scale: 1 });
    const { items, styles } = await page.getTextContent();
    const spans: PdfSpan[] = [];
    let cursor = 0;
    // Characters skipped over by items that matched nothing; bounds how far a later item
    // may look ahead to find its place again.
    let slack = 0;
    for (const item of items) {
      if (!("str" in item) || !item.str) {
        continue;
      }
      // After a skipped run the cursor still points at that run's start; a match there or
      // early in the skipped text would bind this run to text the skipped run covered.
      let found = !slack && matchAt(text, item.str, cursor) ? cursor : -1;
      if (found < 0) {
        if (!item.str.trim()) {
          continue;
        }
        let from = cursor;
        while (from < text.length && /\s/u.test(text[from]!)) {
          from++;
        }
        found = slack
          ? findOnlyNear(text, item.str, from, from + slack + RESYNC_TOLERANCE)
          : matchAt(text, item.str, from)
            ? from
            : -1;
      }
      if (found < 0) {
        // One run that does not match (a ligature, a glyph the two engines read
        // differently) loses only its own selection, never the whole page.
        slack += item.str.length;
        continue;
      }
      slack = 0;
      cursor = found;
      const at = cursor;
      cursor += item.str.length;
      const [a, b, c, d, x, y] = Util.transform(viewport.transform, item.transform);
      const angle = Math.atan2(b, a);
      const height = Math.hypot(c, d);
      const style = styles[item.fontName];
      const ascent = height * (style?.ascent || 0.8);
      const size = height / viewport.width;
      const width = (item.width * viewport.scale) / viewport.width;
      if (!(size > 0 && width > 0) || ![angle, x, y, size, width, ascent].every(Number.isFinite)) {
        continue;
      }
      spans.push({
        start: start + at,
        end: start + cursor,
        left: (x + ascent * Math.sin(angle)) / viewport.width,
        top: (y - ascent * Math.cos(angle)) / viewport.height,
        angle,
        size,
        width,
        family:
          style?.fontFamily === "serif"
            ? "serif"
            : style?.fontFamily === "monospace"
              ? "monospace"
              : "sans-serif",
      });
    }
    return spans;
  } finally {
    await task.destroy();
  }
}
