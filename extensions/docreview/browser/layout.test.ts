import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { renderReviewBody } from "../browser-api.js";
import { mountReviewLayout } from "./layout.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function mount(load: Promise<Record<string, unknown>>, status = "ok") {
  const dom = new JSDOM("<main></main>");
  const root = dom.window.document.querySelector("main")!.attachShadow({ mode: "open" });
  root.innerHTML = renderReviewBody();
  const abort = new AbortController();
  const write = vi.fn();
  const showToast = vi.fn();
  const request = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (method === "users.prefs.get") {
      const entries = await load;
      return { status: "ok", entries } as T;
    }
    if (method !== "users.prefs.set") {
      throw new Error(method);
    }
    write(params);
    return { status } as T;
  };
  mountReviewLayout(root, { request, locale: "en", ui: { showToast } }, abort.signal);
  cleanups.push(() => {
    abort.abort();
    dom.window.close();
  });
  const query = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const key = (name: string, pressed: string) =>
    query('[data-resize="' + name + '"]').dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: pressed }),
    );
  return {
    write,
    showToast,
    query,
    key,
    PointerEvent: dom.window.PointerEvent,
    shell: query(".app-shell"),
    toggle: query("#toggle-bottom"),
  };
}

it("restores only bounded layout values and keeps the editor draft across collapse", async () => {
  const ui = mount(
    Promise.resolve({
      "ui.docreview.docs": -100,
      "ui.docreview.remarks": 900,
      "ui.docreview.stack": "bad",
      "ui.docreview.bottom": 250,
      "ui.docreview.collapsed": true,
    }),
  );
  await vi.waitFor(() => expect(ui.toggle.getAttribute("aria-expanded")).toBe("false"));
  expect(ui.shell.style.getPropertyValue("--review-docs")).toBe("180px");
  expect(ui.shell.style.getPropertyValue("--review-remarks")).toBe("520px");
  expect(ui.shell.style.getPropertyValue("--review-stack")).toBe("");
  expect(ui.shell.style.getPropertyValue("--review-bottom")).toBe("250px");
  expect(ui.write).not.toHaveBeenCalled();
  expect(ui.query('[data-slot="writeback-error"]').closest("#review-bottom")).toBeNull();
  ui.toggle.click();
  const draft = ui.shell.querySelector("textarea")!;
  draft.value = "Unsaved";
  ui.toggle.click();
  ui.toggle.click();
  expect(ui.shell.querySelector("textarea")?.value).toBe("Unsaved");
  await vi.waitFor(() => expect(ui.write).toHaveBeenCalledTimes(3));
  expect(ui.write).toHaveBeenLastCalledWith({ entries: { "ui.docreview.collapsed": false } });
});

it("persists keyboard changes as profile fields and ignores late reads for edited fields", async () => {
  const ui = mount(
    Promise.resolve({
      "ui.docreview.remarks": 300,
      "ui.docreview.docs": 205,
      "ui.docreview.collapsed": false,
    }),
  );
  ui.key("remarks", "End");
  ui.key("bottom", "Home");
  ui.toggle.click();
  await vi.waitFor(() => expect(ui.write).toHaveBeenCalledTimes(3));
  expect(ui.write).toHaveBeenNthCalledWith(1, { entries: { "ui.docreview.remarks": 520 } });
  expect(ui.write).toHaveBeenNthCalledWith(2, { entries: { "ui.docreview.bottom": 96 } });
  expect(ui.shell.style.getPropertyValue("--review-docs")).toBe("205px");
  expect(ui.shell.style.getPropertyValue("--review-remarks")).toBe("520px");
  expect(ui.toggle.getAttribute("aria-expanded")).toBe("false");
});

it("keeps local changes when there is no durable profile and reports failed persistence", async () => {
  const ui = mount(Promise.resolve({}), "no_durable_identity");
  ui.toggle.click();
  await vi.waitFor(() => expect(ui.showToast).toHaveBeenCalledOnce());
  expect(ui.toggle.getAttribute("aria-expanded")).toBe("false");
});

it("previews pointer drags, rolls back lost capture and saves only on release", async () => {
  const ui = mount(Promise.resolve({ "ui.docreview.docs": 260 }));
  const handle = ui.query('[data-resize="docs"]');
  handle.setPointerCapture = vi.fn();
  Object.defineProperty(ui.query(".pane-docs"), "offsetWidth", { value: 260 });
  const pointer = (type: string, clientX: number) =>
    handle.dispatchEvent(new ui.PointerEvent(type, { isPrimary: true, pointerId: 3, clientX }));
  const width = () => ui.shell.style.getPropertyValue("--review-docs");
  await vi.waitFor(() => expect(width()).toBe("260px"));
  pointer("pointerdown", 260);
  pointer("pointermove", 280);
  expect(width()).toBe("280px");
  pointer("lostpointercapture", 280);
  expect(width()).toBe("260px");
  pointer("pointerdown", 260);
  pointer("pointermove", 290);
  expect(ui.write).not.toHaveBeenCalled();
  pointer("pointerup", 300);
  await vi.waitFor(() => expect(ui.write).toHaveBeenCalledOnce());
  expect(ui.write).toHaveBeenCalledWith({ entries: { "ui.docreview.docs": 300 } });
});
