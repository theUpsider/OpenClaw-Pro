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
    history: [
      { at: "2026-12-22T10:00:00.000Z", by: "operator", origin: "human", action: "created" },
    ],
    anchor: { kind: "text-quote", quote: "x", fileSha256: "s", range: { start, end } },
    ...extra,
  } as Annotation;
}

/** Mounts the native page against a fake gateway that applies changes with the real domain rules. */
function mount(
  options: {
    locale?: string;
    annotations?: Annotation[];
    status?: Record<string, unknown>;
    skipped?: { annotationId: string; reason: string }[];
  } = {},
) {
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
          ...(options.status ? { status: options.status } : {}),
        };
      case "docreview.document.read":
        return {
          text: "one line of text",
          currentRevision: { id: "rev1", skipped: options.skipped ?? [] },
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
          const updated = updateAnnotation(
            next.get(change.annotationId)!,
            parsePatch(change.patch),
            {
              by: "operator",
              origin: "human",
              ...(change.expect ? { expect: change.expect } : {}),
            },
          );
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
  const $ = (selector: string) => root.querySelector<HTMLElement>(selector);
  const ready = () =>
    vi.waitFor(() => expect($('[data-region="review"]')!.dataset.state).toBe("ready"));
  const key = (init: KeyboardEventInit, target: Element = $("#doc")!) =>
    target.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { bubbles: true, composed: true, ...init }),
    );
  const click = (target: Element, init: MouseEventInit = {}) =>
    target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, button: 0, ...init }));
  const bulkCalls = () =>
    request.mock.calls
      .filter(([method]) => method === "docreview.annotations.bulk")
      .map(([, p]) => p);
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
  expect((ui.$("#delete-selected") as HTMLButtonElement).disabled).toBe(false);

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

  await vi.waitFor(() => expect((ui.$("#undo") as HTMLButtonElement).disabled).toBe(false));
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
  const queued = ui.$("#queued") as HTMLDetailsElement;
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
  await vi.waitFor(() => expect((ui.$("#undo") as HTMLButtonElement).disabled).toBe(false));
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
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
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
  expect(selected().toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
    "other",
    "outer",
  ]);
  ui.click(ui.$("#delete-selected")!);
  await vi.waitFor(() => expect(ui.bulkCalls()).toHaveLength(1));
  expect(
    (ui.bulkCalls()[0] as { changes: { annotationId: string }[] }).changes
      .map((change) => change.annotationId)
      .toSorted((a, b) => a.localeCompare(b)),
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
    expect(
      ui.$('.remark[data-annotation-id="a2"] [data-triage="accepted"] span')!.textContent,
    ).toBe("Annehmen"),
  );
});

it("opens the marker menu on right click and changes type and colour as one undoable step each", async () => {
  const ui = mount();
  await ui.ready();
  await vi.waitFor(() => expect(ui.$('mark[data-annotation-id="a1"]')).not.toBeNull());
  const mark = ui.$('mark[data-annotation-id="a1"]')!;
  mark.dispatchEvent(
    new mark.ownerDocument.defaultView!.MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 20,
    }),
  );
  const menu = ui.$("#ctx-menu")!;
  expect(menu.hidden).toBe(false);
  expect(menu.getAttribute("role")).toBe("menu");
  const labels = [...menu.querySelectorAll(".ctx-item")].map(
    (item) => item.querySelector("span:not(.ctx-swatch)")!.textContent,
  );
  expect(labels).toEqual(
    expect.arrayContaining([
      "Edit remark",
      "Underline",
      "Yellow",
      "Accept",
      "Reject",
      "Delete",
      "Copy text",
    ]),
  );
  // Comment needs remark text first; the empty highlight cannot switch to it.
  const comment = [...menu.querySelectorAll<HTMLButtonElement>(".ctx-item")].find(
    (item) => item.textContent === "Comment",
  )!;
  expect(comment.disabled).toBe(true);
  // Arrow keys move focus, Escape closes.
  const first = ui.root.activeElement;
  ui.key({ key: "ArrowDown" }, menu);
  expect(ui.root.activeElement).not.toBe(first);
  [...menu.querySelectorAll<HTMLButtonElement>(".ctx-item")]
    .find((item) => item.textContent === "Underline")!
    .click();
  expect(menu.hidden).toBe(true);
  await vi.waitFor(() =>
    expect(ui.bulkCalls().at(-1)).toMatchObject({
      changes: [{ annotationId: "a1", patch: { tool: "underline" } }],
    }),
  );
  await vi.waitFor(() =>
    expect(ui.$('mark.mark-underline[data-annotation-id="a1"]')).not.toBeNull(),
  );
  ui.key({ key: "z", ctrlKey: true });
  await vi.waitFor(() =>
    expect(ui.bulkCalls().at(-1)).toMatchObject({
      changes: [{ annotationId: "a1", patch: { tool: "highlight" } }],
    }),
  );
});

it("opens the menu from the keyboard and offers undo where no mark is selected", async () => {
  const ui = mount();
  await ui.ready();
  ui.key({ key: "F10", shiftKey: true });
  const menu = ui.$("#ctx-menu")!;
  expect(menu.hidden).toBe(false);
  expect([...menu.querySelectorAll(".ctx-item")].map((item) => item.textContent)).toEqual([
    "UndoCtrl+Z",
    "RedoCtrl+Y",
  ]);
  ui.key({ key: "Escape" }, menu);
  expect(menu.hidden).toBe(true);
});

it("removes empty marks in one step and restores them with one undo", async () => {
  const ui = mount({
    annotations: [
      remark("e1", 0, 3),
      remark("e2", 4, 8),
      remark("c1", 9, 13, { tool: "comment", body: "keep" }),
    ],
  });
  await ui.ready();
  const button = ui.$("#remove-empty") as HTMLButtonElement;
  await vi.waitFor(() => expect(button.hidden).toBe(false));
  expect(button.textContent).toBe("Remove empty marks (2)");
  ui.click(button);
  await vi.waitFor(() => expect(ui.bulkCalls()).toHaveLength(1));
  expect(
    (ui.bulkCalls()[0] as { changes: { annotationId: string }[] }).changes.map(
      (c) => c.annotationId,
    ),
  ).toEqual(["e1", "e2"]);
  await vi.waitFor(() => expect(button.hidden).toBe(true));
  ui.key({ key: "z", ctrlKey: true });
  await vi.waitFor(() => expect(ui.$('mark[data-annotation-id="e2"]')).not.toBeNull());
  expect(ui.$('mark[data-annotation-id="e1"]')).not.toBeNull();
});

it("keeps saying why the document was not accepted after the reviewer touched it again", async () => {
  const status = {
    state: "in-review",
    group: "waiting",
    openAnnotations: 1,
    notAccepted: { reason: "skipped", count: 2, first: "Kürzen wurde nicht umgesetzt" },
  };
  const en = mount({ status });
  await en.ready();
  const why = (ui: ReturnType<typeof mount>) =>
    ui.$('[data-slot="document-state-why"]')!.textContent;
  await vi.waitFor(() =>
    expect(why(en)).toBe(
      "1 open remarks · Not accepted, not implemented (2): Kürzen wurde nicht umgesetzt",
    ),
  );
  const de = mount({ locale: "de-DE", status });
  await de.ready();
  await vi.waitFor(() =>
    expect(why(de)).toBe(
      "1 offene Anmerkungen · Nicht abgenommen, nicht umgesetzt (2): Kürzen wurde nicht umgesetzt",
    ),
  );
  const overtaken = mount({
    status: { ...status, state: "revised", notAccepted: { reason: "reopened" } },
  });
  await overtaken.ready();
  await vi.waitFor(() =>
    expect(why(overtaken)).toBe("New version from main · Not accepted: reopened meanwhile"),
  );
});

it("shows why a one-click accepted remark was not implemented", async () => {
  const ui = mount({
    annotations: [remark("q1", 0, 3, { tool: "comment", body: "Cut", queuedAt: "2026-12-24" })],
    skipped: [{ annotationId: "q1", reason: "conflicts with the style guide" }],
  });
  await ui.ready();
  await vi.waitFor(() =>
    expect(ui.$('#queued-list .remark[data-annotation-id="q1"]')?.textContent).toContain(
      "Skipped: conflicts with the style guide",
    ),
  );
  expect((ui.$("#queued") as HTMLDetailsElement).open).toBe(true);
});
