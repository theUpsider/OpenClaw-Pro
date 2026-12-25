import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import type { createReviewClient } from "../../browser/client.js";
import type { LiveSpeechCallbacks } from "../../browser/live-speech.js";
import type { Annotation } from "../domain/model.js";
import { markdownPreview } from "../formats/markdown-preview.js";
import { applyTextEdits } from "../formats/text.js";
import { mountReviewEditor } from "./editor.js";
import { renderReviewBody } from "./view.js";

type Client = ReturnType<typeof createReviewClient>;
type Review = Awaited<ReturnType<Client["review"]>>;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function remark(id: string, start: number, end: number): Annotation {
  return {
    id,
    documentId: "doc",
    revisionId: "rev",
    origin: "human",
    author: "Reviewer",
    via: "dictation",
    tool: "highlight",
    body: "",
    createdAt: "",
    offsetMs: 0,
    replies: [],
    history: [],
    triage: "pending",
    resolution: "open",
    anchor: { kind: "text-quote", range: { start, end }, quote: "", fileSha256: "hash" },
  };
}

async function mount(text: string, options: Partial<Review> = {}) {
  const dom = new JSDOM("<main></main>");
  const { document } = dom.window;
  const root = document.querySelector("main")!;
  root.innerHTML = renderReviewBody();
  const query = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const format = options.pages ? "pdf" : "markdown";
  const review = vi.fn<Client["review"]>().mockResolvedValue({
    document: { id: "doc", name: "Example", format, sha256: "hash" },
    text,
    revisionId: "rev",
    revisions: [],
    annotations: [],
    reviewToken: "read",
    origin: { agentId: "main", fallback: true },
    currentRevision: {
      id: "rev",
      documentId: "doc",
      kind: "original",
      format,
      author: "Reviewer",
      createdAt: "",
      baseSha256: "hash",
      sha256: "hash",
      payloadName: "file",
      appliedAnnotationIds: [],
      skipped: [],
    },
    preview: format === "markdown" && !options.previewError ? markdownPreview(text) : undefined,
    pages: undefined,
    previewError: undefined,
    ...options,
  });
  const annotate = vi.fn<Client["annotate"]>().mockResolvedValue(remark("created", 0, 1));
  const page = vi.fn<Client["page"]>();
  if (options.pages) {
    Object.assign(dom.window.URL, { createObjectURL: () => "blob:test", revokeObjectURL: vi.fn() });
    Object.assign(dom.window, {
      IntersectionObserver: class {
        constructor(
          private readonly callback: (
            entries: { target: Element; isIntersecting: boolean }[],
          ) => void,
        ) {}
        observe(target: Element) {
          queueMicrotask(() => this.callback([{ target, isIntersecting: true }]));
        }
        unobserve() {}
        disconnect() {}
      },
    });
    page.mockResolvedValue({
      page: 1,
      mimeType: "image/png",
      data: "",
      spans: [0, 3].map((start) => ({
        start,
        end: start + 3,
        left: start / 10,
        top: 0.2,
        size: 0.03,
        width: 0.15,
        angle: 0.2,
        family: "serif",
      })),
    });
  }
  let speech!: LiveSpeechCallbacks<object>;
  let target!: object;
  const start = vi.fn(async (next: object) => {
    target = next;
    return true;
  });
  const retarget = vi.fn();
  const stop = vi.fn(async () => {});
  const editor = mountReviewEditor(root, {
    signal: new AbortController().signal,
    navigate: vi.fn(),
    href: () => "#",
    canWrite: true,
    client: {
      review,
      annotate,
      page,
      list: async () => [],
      dockAvailable: false,
      dictate: async ({ text: body }) => ({ ...remark("spoken", 0, text.length), body }),
      startRevision: vi.fn(),
      revisionId: vi.fn(),
      preAnnotationStatus: vi.fn(),
      requestPreAnnotation: vi.fn(),
      ingest: vi.fn(),
      triage: vi.fn(),
      writeBack: vi.fn(),
      verdict: vi.fn(),
      export: vi.fn(),
      accept: vi.fn(),
      returnDocument: vi.fn(),
      reopen: vi.fn(),
      withdraw: vi.fn(),
      release: vi.fn(),
      incorporate: vi.fn(),
      retryFeedback: vi.fn(),
      archive: vi.fn(),
      restore: vi.fn(),
      archived: vi.fn(),
      changes: vi.fn(),
      revertChanges: vi.fn(),
      update: vi.fn(),
      bulk: vi.fn(),
    },
    speech(callbacks) {
      speech = callbacks;
      return {
        start,
        retarget,
        stop,
        dispose: vi.fn(),
      };
    },
  });
  cleanups.push(() => {
    editor.dispose();
    dom.window.close();
  });
  editor.select("doc");
  await vi.waitFor(
    () => expect(query(options.pages ? ".pdf-layer" : "#doc").textContent).not.toBe(""),
    { interval: 5 },
  );
  function select(selector: string) {
    const range = document.createRange();
    range.selectNodeContents(query(selector));
    const selection = dom.window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    query(selector).dispatchEvent(new dom.window.Event("pointerup", { bubbles: true }));
  }
  function replace(selector: string) {
    select(selector);
    root.querySelector<HTMLTextAreaElement>("#replacement")!.value = "NEW";
    query("#annotate").click();
  }
  return {
    query,
    replace,
    annotate,
    review,
    select,
    start,
    retarget,
    stop,
    partial: () => speech.onPartial(target, "Speaking"),
    finish: () =>
      speech.onFinal(target, "Saved", { id: "s1", capturedAt: new Date().toISOString() }),
  };
}

it.each([
  ["`foo\nbar`", "foo\nbar", "`NEW`"],
  ["|code|\n|---|\n|`x\\|y`|", "x\\|y", "|code|\n|---|\n|`NEW`|"],
  ["\uFEFF  ```foo\n  foo\n  bar\n  ```", "bar", "\uFEFF  ```foo\n  foo\n  NEW\n  ```"],
  ["\uFEFF> ~~~\r\n> foo\r\n> bar\r\n> ~~~", "bar", "\uFEFF> ~~~\r\n> foo\r\n> NEW\r\n> ~~~"],
])("replaces selected code without deleting syntax in %j", async (source, quote, expected) => {
  const ui = await mount(source);
  ui.replace(quote === "bar" ? "code span:last-child" : "code");
  const input = ui.annotate.mock.calls[0]?.[0];
  expect(input).toMatchObject({ quote, proposal: { replacement: "NEW" } });
  expect(
    applyTextEdits(source, [
      { id: "change", range: input!.range, replacement: input!.proposal!.replacement },
    ]).text,
  ).toBe(expected);
});

it("refuses a selection across hidden quote prefixes", async () => {
  const ui = await mount("> ```\n> foo\n> bar\n> ```");
  ui.replace("code");
  expect(ui.annotate).not.toHaveBeenCalled();
  expect(ui.query('[data-slot="annotate-error"]').textContent).not.toBe("");
});

it("keeps distinct marks on source fragments when display offsets are ambiguous", async () => {
  const ui = await mount("foo\\|bar", {
    preview: [{ start: 0, end: 8, value: "foo|bar" }],
    annotations: [remark("a", 0, 3), remark("b", 5, 8)],
  });
  expect(ui.query('#doc mark[data-annotation-id="a"]').textContent).toBe("foo");
  expect(ui.query('#doc mark[data-annotation-id="b"]').textContent).toBe("bar");
});

it("keeps the confirmation when a preview fallback refreshes", async () => {
  const ui = await mount("foo", { previewError: "Showing source." });
  ui.replace("#doc");
  await vi.waitFor(() => expect(ui.review).toHaveBeenCalledTimes(2), { interval: 5 });
  expect(ui.query("#app-status").textContent).toBe("Remark added.");
  expect(ui.query('[data-slot="preview-error"]').textContent).toBe("Showing source.");
});

it.each(["markdown", "pdf"])(
  "updates all %s fragments with one caption outside the PDF text layer",
  async (format) => {
    const pdf = format === "pdf";
    const text = pdf ? "foobar" : "foo**bar**";
    const ui = await mount(text, {
      annotations: [remark("spoken", 0, pdf ? 6 : 8)],
      pages: pdf ? [{ width: 300, height: 400, rotation: 0 }] : undefined,
    });
    const pane = pdf ? ".pdf-layer" : "#doc";
    ui.query("#mark-toggle").click();
    ui.select(pane);
    ui.partial();
    const marks = [...ui.query(pane).querySelectorAll("mark")];
    expect(marks).toHaveLength(2);
    expect(
      marks.every((mark) => mark.hasAttribute("data-target") && mark.dataset.live === "Speaking"),
    ).toBe(true);
    const captions = ui.query(pdf ? "#pages" : "#doc").querySelectorAll("[data-caption]");
    expect(captions).toHaveLength(1);
    expect(captions[0]!.closest(".pdf-layer")).toBeNull();
    expect(ui.query(pane).textContent).toBe("foobar");
    await ui.finish();
    expect(
      marks.every((mark) => mark.title.includes("Saved") && !mark.hasAttribute("data-live")),
    ).toBe(true);
    expect(ui.query("[data-caption]")).toBeNull();
  },
);

/** The events a phone sends: the system owns the selection, so no pointerup follows. */
function touch(ui: Awaited<ReturnType<typeof mount>>, selector: string) {
  const node = ui.query(selector);
  const view = node.ownerDocument.defaultView!;
  const send = (type: string, pointerType = "touch", target: Element = node) =>
    target.dispatchEvent(
      Object.assign(new view.Event(type, { bubbles: true, cancelable: true }), {
        pointerType,
        clientX: 0,
        clientY: 0,
      }),
    );
  const changed = () => node.ownerDocument.dispatchEvent(new view.Event("selectionchange"));
  return {
    send,
    hold(end?: Element) {
      const range = node.ownerDocument.createRange();
      range.selectNodeContents(node);
      if (end) {
        range.setEnd(end, 0);
      }
      view.getSelection()!.removeAllRanges();
      view.getSelection()!.addRange(range);
      changed();
    },
    collapse() {
      view.getSelection()!.removeAllRanges();
      changed();
    },
  };
}
const settled = (ms = 200) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

it.each(["markdown", "pdf"])(
  "takes a %s touch selection from selectionchange and keeps it through the tap on a control",
  async (format) => {
    const pdf = format === "pdf";
    const ui = await mount(pdf ? "foobar" : "foo bar", {
      pages: pdf ? [{ width: 300, height: 400, rotation: 0 }] : undefined,
    });
    const finger = touch(ui, pdf ? ".pdf-layer" : "#doc");
    finger.send("pointerdown");
    finger.hold();
    finger.send("pointercancel");
    await vi.waitFor(() => expect(ui.query('[data-slot="selection"]').hidden).toBe(false));
    expect(ui.query("#touch-bar").hidden).toBe(false);

    // The tap collapses the native selection before the click arrives.
    finger.send("pointerdown", "touch", ui.query("#touch-comment"));
    finger.collapse();
    await settled();
    ui.query("#touch-comment").click();
    ui.query("#remark").closest("textarea")!.value = "Shorter";
    ui.query("#annotate").click();
    expect(ui.annotate).toHaveBeenCalledTimes(1);
    expect(ui.annotate.mock.calls[0]![0]).toMatchObject({
      tool: "comment",
      body: "Shorter",
      quote: pdf ? "foobar" : "foo bar",
    });
    await vi.waitFor(() => expect(ui.query("#touch-bar").hidden).toBe(true));
  },
);

it("leaves a long press to the native selection and ends it with a tap in the document", async () => {
  const ui = await mount("foo bar");
  const finger = touch(ui, "#doc");
  finger.send("pointerdown");
  finger.hold();
  // dispatchEvent returns false once a handler suppressed the system's own long press.
  expect(finger.send("contextmenu")).toBe(true);
  await settled(650);
  expect(ui.query("#ctx-menu").hidden).toBe(true);
  expect(ui.query("#touch-bar").hidden).toBe(false);

  finger.send("pointerdown");
  finger.collapse();
  await vi.waitFor(() => expect(ui.query("#touch-bar").hidden).toBe(true));
  expect(ui.query('[data-slot="selection"]').hidden).toBe(true);
});

it("keeps the passage when a handle is dragged past the end of the document", async () => {
  const ui = await mount("foo bar");
  const finger = touch(ui, "#doc");
  finger.send("pointerdown");
  finger.hold();
  await vi.waitFor(() => expect(ui.query("#touch-bar").hidden).toBe(false));
  finger.hold(ui.query("#annotate"));
  await settled();
  expect(ui.query("#touch-bar").hidden).toBe(false);
  ui.query("#touch-mark").click();
  expect(ui.annotate.mock.calls[0]?.[0]).toMatchObject({ tool: "highlight", quote: "foo bar" });
});

it("dictates about the held passage and returns to general notes when it is let go", async () => {
  const ui = await mount("foo bar");
  const finger = touch(ui, "#doc");
  finger.send("pointerdown");
  finger.hold();
  await vi.waitFor(() => expect(ui.query("#touch-bar").hidden).toBe(false));
  // The tap on the microphone collapses the native selection first.
  finger.send("pointerdown", "touch", ui.query("#live-toggle"));
  finger.collapse();
  ui.query("#live-toggle").click();
  expect(ui.start.mock.calls[0]?.[0]).toMatchObject({
    kind: "passage",
    anchor: { quote: "foo bar" },
  });
  await settled(900);
  expect(ui.retarget).not.toHaveBeenCalled();

  finger.send("pointerdown", "touch", ui.query("#touch-close"));
  ui.query("#touch-close").click();
  expect(ui.retarget.mock.calls.at(-1)?.[0]).toMatchObject({ kind: "general" });
});

it("moves armed speech to the passage although a control collapses the selection", async () => {
  const ui = await mount("foo bar");
  ui.query("#mark-toggle").click();
  const finger = touch(ui, "#doc");
  finger.send("pointerdown");
  finger.hold();
  await vi.waitFor(() => expect(ui.query("#touch-bar").hidden).toBe(false));
  finger.send("pointerdown", "touch", ui.query("#touch-more"));
  finger.collapse();
  await vi.waitFor(() =>
    expect(ui.start.mock.calls[0]?.[0]).toMatchObject({ anchor: { quote: "foo bar" } }),
  );
  ui.stop.mockClear();
  ui.query("#touch-close").click();
  expect(ui.stop).toHaveBeenCalledTimes(1);
});

it("keeps an explicit choice of general notes over a selection that is still settling", async () => {
  const ui = await mount("foo bar");
  ui.query("#live-toggle").click();
  const finger = touch(ui, "#doc");
  finger.send("pointerdown");
  finger.hold();
  await vi.waitFor(() => expect(ui.query("#touch-bar").hidden).toBe(false));
  finger.send("pointerdown", "touch", ui.query("#live-general"));
  finger.collapse();
  ui.query("#live-general").click();
  await settled(900);
  expect(ui.start).toHaveBeenCalledTimes(1);
  expect(ui.retarget.mock.calls.at(-1)?.[0]).toMatchObject({ kind: "general" });
});

it("lets the passage go when the view or the revision changes", async () => {
  const ui = await mount("foo **bar**");
  const finger = touch(ui, "#doc");
  const choose = async () => {
    finger.send("pointerdown");
    finger.hold();
    await vi.waitFor(() => expect(ui.query("#touch-bar").hidden).toBe(false));
  };
  await choose();
  finger.send("pointerdown", "touch", ui.query('[data-view="text"]'));
  finger.collapse();
  ui.query('[data-view="text"]').click();
  expect(ui.query("#touch-bar").hidden).toBe(true);

  await choose();
  const first = await ui.review.mock.results[0]!.value;
  ui.review.mockResolvedValue({
    ...first,
    text: "New paragraph. foo **bar**",
    revisionId: "rev2",
  });
  ui.query("#refresh-review").click();
  await vi.waitFor(() => expect(ui.query("#doc").textContent).toContain("New paragraph."));
  await settled();
  expect(ui.query("#touch-bar").hidden).toBe(true);
  expect(ui.query('[data-slot="selection"]').hidden).toBe(true);
});

it("keeps the mouse flow: selectionchange alone selects nothing and right click opens the menu", async () => {
  const ui = await mount("foo bar");
  const mouse = touch(ui, "#doc");
  mouse.send("pointerdown", "mouse");
  mouse.hold();
  await settled();
  expect(ui.query('[data-slot="selection"]').hidden).toBe(true);
  expect(mouse.send("contextmenu", "mouse")).toBe(false);
  expect(ui.query("#ctx-menu").hidden).toBe(false);
  expect(ui.query("#touch-bar").hidden).toBe(true);
});
