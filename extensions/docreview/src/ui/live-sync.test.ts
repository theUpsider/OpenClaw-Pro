import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { mountReviewEditor } from "./editor.js";
import { renderReviewBody } from "./view.js";

let cleanup: () => void;
afterEach(() => {
  cleanup?.();
  vi.useRealTimers();
});

function mount() {
  vi.useFakeTimers();
  const dom = new JSDOM("<main></main>", { pretendToBeVisual: true });
  const doc = dom.window.document;
  const root = doc.querySelector("main")!;
  root.innerHTML = renderReviewBody();
  const abort = new AbortController();
  const row = { id: "one", name: "one.txt", format: "text" };
  const data = {
    document: row,
    origin: { agentId: "main" },
    revisionId: "r1",
    text: "one two",
    revisions: [],
    annotations: [
      {
        id: "a1",
        documentId: "one",
        revisionId: "r1",
        origin: "agent",
        tool: "comment",
        body: "before",
        triage: "pending",
        resolution: "open",
        history: [],
        anchor: { kind: "text-quote", quote: "one", range: { start: 0, end: 3 } },
      },
    ],
  };
  const client = {
    list: vi.fn(async () => [row]),
    review: vi.fn(async (id: string) => structuredClone({ ...data, document: { ...row, id } })),
  };
  const editor = mountReviewEditor(root, {
    client: client as unknown as Parameters<typeof mountReviewEditor>[1]["client"],
    signal: abort.signal,
    canWrite: true,
    href: (id) => id,
    navigate: vi.fn(),
  });
  cleanup = () => {
    editor.dispose();
    abort.abort();
    dom.window.close();
  };
  editor.select("one");
  return { client, data, editor, doc, abort, window: dom.window };
}

it("updates agent edits and the inbox even when revision and annotation count stay fixed", async () => {
  const { client, data, doc, window } = mount();
  await vi.advanceTimersByTimeAsync(0);
  const draft = doc.querySelector<HTMLTextAreaElement>("#remark")!;
  draft.value = "unsaved";
  const mark = doc.querySelector("#doc mark")!;
  expect(mark).toBeTruthy();
  window.getSelection()!.setBaseAndExtent(mark.firstChild!, 0, mark.firstChild!, 3);
  data.annotations[0]!.body = "agent changed this";
  client.list.mockResolvedValue([
    data.document,
    { ...data.document, id: "two", name: "incoming.txt" },
  ]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(doc.querySelector("#annotations")!.textContent).toContain("agent changed this");
  expect(doc.body.textContent).toContain("incoming.txt");
  expect(draft.value).toBe("unsaved");
  expect(window.getSelection()!.toString()).toBe("one");
  const current = doc.querySelector("#doc mark");
  await vi.advanceTimersByTimeAsync(5000);
  expect(doc.querySelector("#doc mark")).toBe(current);
  data.annotations = [];
  await vi.advanceTimersByTimeAsync(5000);
  expect(doc.querySelector("#doc mark")).toBeNull();
});

it("keeps the previous view on disconnect and postpones new anchors until drafts clear", async () => {
  const { client, data, doc } = mount();
  await vi.advanceTimersByTimeAsync(0);
  client.review.mockRejectedValueOnce(new Error("offline"));
  client.list.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(5000);
  expect(doc.querySelector('[data-region="review"]')?.getAttribute("data-state")).toBe("ready");
  const draft = doc.querySelector<HTMLTextAreaElement>("#remark")!;
  draft.value = "still typing";
  data.revisionId = "r2";
  data.text = "replacement";
  await vi.advanceTimersByTimeAsync(5000);
  expect(doc.querySelector("#doc")!.textContent).toBe("one two");
  draft.value = "";
  await vi.advanceTimersByTimeAsync(5000);
  expect(doc.querySelector("#doc")!.textContent).toBe("replacement");
});

it("ignores stale A→B→A responses, avoids overlap and stops on abort", async () => {
  const { client, data, doc, editor, abort } = mount();
  await vi.advanceTimersByTimeAsync(0);
  const pending = Promise.withResolvers<typeof data>();
  client.review.mockReturnValueOnce(pending.promise);
  await vi.advanceTimersByTimeAsync(15000);
  expect(client.review).toHaveBeenCalledTimes(2);
  editor.select("two");
  editor.select("one");
  pending.resolve({ ...data, text: "obsolete" });
  await vi.advanceTimersByTimeAsync(0);
  expect(doc.querySelector("#doc")!.textContent).toBe("one two");
  abort.abort();
  await vi.advanceTimersByTimeAsync(10000);
  expect(client.review).toHaveBeenCalledTimes(4);
  expect(client.list).toHaveBeenCalledTimes(2);
});

it("pauses while hidden and refreshes the agent on resume without a revision change", async () => {
  const { client, data, doc, window } = mount();
  await vi.advanceTimersByTimeAsync(0);
  const hidden = vi.spyOn(doc, "hidden", "get").mockReturnValue(true);
  doc.dispatchEvent(new window.Event("visibilitychange"));
  data.origin.agentId = "other-agent";
  await vi.advanceTimersByTimeAsync(15000);
  expect(client.review).toHaveBeenCalledTimes(1);
  expect(client.list).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  doc.dispatchEvent(new window.Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(doc.querySelector('[data-slot="agent-note"]')!.textContent).toContain("other-agent");
  hidden.mockRestore();
});

it("requires a fresh acknowledgement when the open remarks change", async () => {
  const { data, doc } = mount();
  await vi.advanceTimersByTimeAsync(0);
  doc.querySelector<HTMLButtonElement>('[data-decision="accept"]')!.click();
  const ack = doc.querySelector<HTMLInputElement>("#verdict-ack")!;
  ack.click();
  expect(ack.checked).toBe(true);
  data.annotations.push({ ...data.annotations[0]!, id: "another" });
  await vi.advanceTimersByTimeAsync(5000);
  expect(ack.checked).toBe(false);
});
