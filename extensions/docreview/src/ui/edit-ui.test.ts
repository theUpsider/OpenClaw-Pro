import { JSDOM } from "jsdom";
import type {
  ControlUiHost,
  ControlUiPage,
  ControlUiViewContext,
} from "openclaw/plugin-sdk/control-ui";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "../../browser/index.js";
import { parsePatch, updateAnnotation } from "../domain/annotations.js";
import type { Annotation } from "../domain/model.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function remark(id: string, start: number, end: number, extra: Partial<Annotation> = {}) {
  return {
    id,
    documentId: "one",
    revisionId: "rev1",
    tool: "highlight",
    body: "",
    origin: "human",
    author: "operator",
    createdAt: "2026-12-22T10:00:00.000Z",
    offsetMs: 0,
    via: "ui",
    triage: "accepted",
    resolution: "open",
    replies: [],
    history: [{ at: "2026-12-22T10:00:00.000Z", by: "operator", origin: "human", action: "created" }],
    anchor: { kind: "text-quote", quote: "x", fileSha256: "s", range: { start, end } },
    ...extra,
  } as Annotation;
}

/** Mounts the native page against a fake gateway that applies changes with the real domain rules. */
function mount(options: { locale?: string; annotations?: Annotation[] } = {}) {
  const dom = new JSDOM("<main></main>", { pretendToBeVisual: true });
  const container = dom.window.document.querySelector("main")!;
  const abort = new AbortController();
  let stored: Annotation[] = options.annotations ?? [
    remark("a1", 0, 3),
    remark("a2", 4, 9, {
      tool: "comment",
      body: "Agent idea",
      origin: "agent",
      via: "agent",
      triage: "pending",
    }),
  ];
  const doc = { id: "one", name: "one.txt", format: "text" };
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "docreview.documents.list":
        return { documents: [doc] };
      case "docreview.status":
        return { annotations: stored.length, openAnnotations: 1 };
      case "docreview.review.snapshot":
        return {
          document: doc,
          revisionId: "rev1",
          annotations: stored.filter((entry) => !entry.deletedAt),
          revisions: [],
        };
      case "docreview.document.read":
        return {
          text: "one line of text",
          currentRevision: { id: "rev1" },
          reviewToken: "t1",
          origin: { agentId: "main", fallback: false },
        };
      case "docreview.annotations.bulk": {
        const changes = params.changes as {
          annotationId: string;
          patch: unknown;
          expect?: { historyLength: number };
        }[];
        const next = new Map(stored.map((entry) => [entry.id, entry]));
        const touched: Annotation[] = [];
        for (const change of changes) {
          const updated = updateAnnotation(next.get(change.annotationId)!, parsePatch(change.patch), {
            by: "operator",
            origin: "human",
            ...(change.expect ? { expect: change.expect } : {}),
          });
          next.set(updated.id, updated);
          touched.push(updated);
        }
        stored = [...next.values()];
        return { annotations: touched };
      }
      default:
        return {};
    }
  });
  const registerPage = vi.fn((_page: ControlUiPage) => () => {});
  const host = {
    dock: { openSession: vi.fn() },
    sessions: { create: vi.fn() },
    connection: { canWrite: true },
    locale: options.locale ?? "en",
    request,
    subscribe: vi.fn(() => () => {}),
    navigation: { openPage: vi.fn(), pageHref: vi.fn(() => "/x") },
    ui: { registerPage, registerNavigation: vi.fn(() => () => {}) },
  } as unknown as ControlUiHost;
  const deactivate = plugin.activate(host);
  const page = registerPage.mock.calls[0]![0];
  const context: ControlUiViewContext = {
    props: { documentId: "one" },
    signal: abort.signal,
    host,
    presented: true,
    mountDefault: () => () => {},
  };
  const view = page.mount(container, context);
  const root = container.firstElementChild!.shadowRoot!;
  cleanups.push(() => {
    view?.dispose?.();
    if (typeof deactivate === "function") {
      deactivate();
    }
    abort.abort();
    dom.window.close();
  });
  const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector);
  const ready = () =>
    vi.waitFor(() => expect($('[data-region="review"]')!.dataset.state).toBe("ready"));
  const key = (init: KeyboardEventInit, target: Element = $("#doc")!) =>
    target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, composed: true, ...init }));
  const click = (target: Element, init: MouseEventInit = {}) =>
    target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, button: 0, ...init }));
  const bulkCalls = () =>
    request.mock.calls.filter(([method]) => method === "docreview.annotations.bulk").map(([, p]) => p);
  return { root, $, ready, key, click, request, bulkCalls, stored: () => stored };
}

it("selects a mark by click, deletes it with Delete, and Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y undo and redo", async () => {
  const ui = mount();
  await ui.ready();
  const mark = () => ui.$('mark[data-annotation-id="a1"]');
  await vi.waitFor(() => expect(mark()).not.toBeNull());
  ui.click(mark()!);
  expect(mark()!.classList.contains("is-selected")).toBe(true);
  expect(ui.$('.remark[data-annotation-id="a1"]')!.dataset.selected).toBe("true");
  expect(ui.$<HTMLButtonElement>("#delete-selected")!.disabled).toBe(false);

  ui.key({ key: "Delete" });
  await vi.waitFor(() => expect(mark()).toBeNull());
  expect(ui.bulkCalls().at(-1)).toEqual({
    documentId: "one",
    changes: [{ annotationId: "a1", patch: { deleted: true }, expect: { historyLength: 1 } }],
    origin: "human",
  });
  expect(ui.$('.remark[data-annotation-id="a1"]')).toBeNull();
  // The record is still stored, only marked deleted.
  expect(ui.stored().find((entry) => entry.id === "a1")?.deletedAt).toBeTruthy();

  await vi.waitFor(() => expect(ui.$<HTMLButtonElement>("#undo")!.disabled).toBe(false));
  ui.key({ key: "z", ctrlKey: true });
  await vi.waitFor(() => expect(mark()).not.toBeNull());
  expect(ui.bulkCalls().at(-1)).toMatchObject({
    changes: [{ annotationId: "a1", patch: { deleted: false }, expect: { historyLength: 2 } }],
  });

  ui.key({ key: "Z", ctrlKey: true, shiftKey: true });
  await vi.waitFor(() => expect(mark()).toBeNull());
  ui.key({ key: "z", metaKey: true });
  await vi.waitFor(() => expect(mark()).not.toBeNull());
  ui.key({ key: "y", ctrlKey: true });
  await vi.waitFor(() => expect(mark()).toBeNull());
  expect(ui.bulkCalls()).toHaveLength(5);
});

it("accepts with one click: the mark leaves the document and the remark waits in the queue", async () => {
  const ui = mount();
  await ui.ready();
  await vi.waitFor(() => expect(ui.$('mark[data-annotation-id="a2"]')).not.toBeNull());
  ui.click(ui.$('.remark[data-annotation-id="a2"] [data-triage="accepted"]')!);
  await vi.waitFor(() => expect(ui.$('mark[data-annotation-id="a2"]')).toBeNull());
  expect(ui.bulkCalls().at(-1)).toMatchObject({
    changes: [{ annotationId: "a2", patch: { triage: "accepted", queued: true } }],
  });
  const queued = ui.$<HTMLDetailsElement>("#queued")!;
  expect(queued.hidden).toBe(false);
  expect(queued.open).toBe(false);
  expect(ui.$('[data-slot="queued-summary"]')!.textContent).toBe(
    "Accepted, will be incorporated (1)",
  );
  expect(ui.$('#queued-list .remark[data-annotation-id="a2"]')).not.toBeNull();
  expect(ui.$('#annotations .remark[data-annotation-id="a2"]')).toBeNull();
  // A person's own remark is queued without touching its triage.
  ui.click(ui.$('.remark[data-annotation-id="a1"] [data-triage="accepted"]')!);
  await vi.waitFor(() =>
    expect(ui.bulkCalls().at(-1)).toMatchObject({
      changes: [{ annotationId: "a1", patch: { queued: true } }],
    }),
  );
  // Undo brings the mark back.
  await vi.waitFor(() => expect(ui.$<HTMLButtonElement>("#undo")!.disabled).toBe(false));
  ui.click(ui.$("#undo")!);
  await vi.waitFor(() => expect(ui.$('mark[data-annotation-id="a1"]')).not.toBeNull());
});

it("rejects with one click and removes mark and card", async () => {
  const ui = mount();
  await ui.ready();
  await vi.waitFor(() => expect(ui.$('mark[data-annotation-id="a2"]')).not.toBeNull());
  ui.click(ui.$('.remark[data-annotation-id="a2"] [data-triage="rejected"]')!);
  await vi.waitFor(() => expect(ui.$('.remark[data-annotation-id="a2"]')).toBeNull());
  expect(ui.$('mark[data-annotation-id="a2"]')).toBeNull();
  expect(ui.bulkCalls().at(-1)).toMatchObject({
    changes: [{ annotationId: "a2", patch: { triage: "rejected" } }],
  });
});

it("keeps Delete and Ctrl+Z native inside text fields", async () => {
  const ui = mount();
  await ui.ready();
  await vi.waitFor(() => expect(ui.$('mark[data-annotation-id="a1"]')).not.toBeNull());
  ui.click(ui.$('mark[data-annotation-id="a1"]')!);
  ui.key({ key: "Delete" }, ui.$("#remark")!);
  ui.key({ key: "z", ctrlKey: true }, ui.$("#remark")!);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(ui.bulkCalls()).toHaveLength(0);
  // Esc clears the selection.
  ui.key({ key: "Escape" });
  expect(ui.$('mark[data-annotation-id="a1"]')!.classList.contains("is-selected")).toBe(false);
});

it("selects several marks with Shift-click and cycles through overlapping marks", async () => {
  const ui = mount({
    annotations: [remark("outer", 0, 8), remark("inner", 2, 5), remark("other", 9, 13)],
  });
  await ui.ready();
  await vi.waitFor(() => expect(ui.$('mark[data-annotation-id="inner"]')).not.toBeNull());
  const inner = ui.$('mark[data-annotation-id="inner"]')!;
  ui.click(inner);
  const selected = () =>
    [...ui.root.querySelectorAll<HTMLElement>(".remark[data-selected='true']")].map(
      (card) => card.dataset.annotationId,
    );
  expect(selected()).toEqual(["inner"]);
  ui.click(ui.$('mark[data-annotation-id="inner"]')!);
  expect(selected()).toEqual(["outer"]);
  ui.click(ui.$('mark[data-annotation-id="other"]')!, { shiftKey: true });
  expect(selected().toSorted()).toEqual(["other", "outer"]);
  ui.click(ui.$("#delete-selected")!);
  await vi.waitFor(() => expect(ui.bulkCalls()).toHaveLength(1));
  expect(
    (ui.bulkCalls()[0] as { changes: { annotationId: string }[] }).changes
      .map((change) => change.annotationId)
      .toSorted(),
  ).toEqual(["other", "outer"]);
});

it("labels the editing controls in German", async () => {
  const ui = mount({ locale: "de-DE" });
  await ui.ready();
  expect(ui.$('[data-tool="select"] span')!.textContent).toBe("Auswählen");
  expect(ui.$("#delete-selected span")!.textContent).toBe("Löschen");
  expect(ui.$("#undo")!.getAttribute("aria-label")).toBe("Rückgängig");
  expect(ui.$("#undo")!.title).toContain("Strg+Z");
  await vi.waitFor(() =>
    expect(ui.$('.remark[data-annotation-id="a2"] [data-triage="accepted"] span')!.textContent).toBe(
      "Annehmen",
    ),
  );
});
