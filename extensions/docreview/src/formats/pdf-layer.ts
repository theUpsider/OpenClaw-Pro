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
    for (const item of items) {
      if (!("str" in item) || !item.str) {
        continue;
      }
      if (!text.startsWith(item.str, cursor)) {
        if (!item.str.trim()) {
          continue;
        }
        while (cursor < text.length && /\s/u.test(text[cursor]!)) {
          cursor++;
        }
        if (!text.startsWith(item.str, cursor)) {
          return [];
        }
      }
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
        if (!item.str.trim()) {
          continue;
        }
        return [];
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
    return text.slice(cursor).trim() ? [] : spans;
  } finally {
    await task.destroy();
  }
}
