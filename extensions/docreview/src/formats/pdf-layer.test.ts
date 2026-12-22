import { describe, expect, it, vi } from "vitest";
import { pdfLayer } from "./pdf-layer.js";

const getTextContent = vi.hoisted(() => vi.fn());

vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  getDocument: () => ({
    promise: Promise.resolve({
      getPage: () => ({
        getViewport: () => ({ width: 300, height: 400, scale: 1 }),
        getTextContent,
      }),
    }),
    destroy: async () => {},
  }),
  Util: { transform: (_viewport: unknown, transform: number[]) => transform },
}));

async function layer(text: string, runs: string[]) {
  getTextContent.mockResolvedValueOnce({
    items: runs.map((str, index) => ({
      str,
      width: 20,
      transform: [10, 0, 0, 10, 30 * index, 10],
      fontName: "font",
    })),
    styles: {},
  });
  const prefix = "First\n\n";
  const content = {
    text: prefix + text + "\n\nLast",
    starts: [0, prefix.length, prefix.length + text.length + 2],
    pages: [],
  };
  const spans = await pdfLayer(new Uint8Array(), 2, content);
  return spans.map(({ start, end, left }) => [start, end, content.text.slice(start, end), left]);
}

describe("PDF page selection", () => {
  it("does not map a synthetic space at a line break to the next line's space", async () => {
    expect(await layer("Hello\nWorld again.", ["Hello", " ", "World", " again."])).toEqual([
      [7, 12, "Hello", 0],
      [13, 18, "World", 0.2],
      [18, 25, " again.", 0.3],
    ]);
  });

  it("keeps repeated words at their own positions across whitespace differences", async () => {
    expect(await layer("Go\n\nGo Go", ["Go", "Go", " ", "Go"])).toEqual([
      [7, 9, "Go", 0],
      [11, 13, "Go", 0.1],
      [13, 14, " ", 0.2],
      [14, 16, "Go", 0.3],
    ]);
  });

  it.each([
    ["office ﬁle file", ["office", "file"]],
    ["Go extra Go", ["Go", "Go"]],
    ["Go Go", ["Go", "missing", "Go"]],
    ["Go Go Go", ["Go", "Go"]],
    ["Go", ["Go", "Go"]],
  ] as const)("falls back rather than guessing offsets for %s", async (text, runs) => {
    expect(await layer(text, [...runs])).toEqual([]);
  });
});
