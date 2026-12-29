/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { registerAtlasEnglish } from "../../i18n/locales/en-atlas.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { AtlasScope } from "./atlas-owner.ts";
import type { SpaceDetail } from "./atlas-space-model.ts";
import { AtlasSpace } from "./atlas-space.tsx";

registerEnglishCatalog(registerAtlasEnglish);
beforeEach(() => {
  // Start directly in the accessible list; no canvas or layout engine is needed.
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanupSolid();
  vi.unstubAllGlobals();
});

function card(id: string): SpaceDetail {
  return {
    id,
    title: "Card " + id,
    status: "blocked",
    priority: "normal",
    labels: ["decision"],
    boardId: "demo",
    position: 1,
    createdAt: 1,
    updatedAt: 2,
    archived: false,
    claimed: false,
    decision: true,
    links: [],
    linksTruncated: false,
    artifactCount: 0,
    openReviewDocumentIds: [],
    choices: { structured: true, options: [{ label: "First" }, { label: "Second" }] },
  };
}

async function setup() {
  const a = card("A");
  const b = card("B");
  const catalog = [a, b];
  const detail = vi.fn(async (id: string): Promise<unknown> => ({
    card: id === a.id ? a : b,
    revision: 1,
  }));
  const move = vi.fn(async (): Promise<unknown> => ({
    card: { ...a, status: "ready", labels: [], updatedAt: 4 },
  }));
  const comment = vi.fn(() => ({ card: { ...a, updatedAt: 3 } }));
  const request: AtlasScope["request"] = async (method, params) => {
    switch (method) {
      case "workboard.cards.overview": {
        const cards = "q" in params ? [a] : [...catalog];
        return { cards, total: cards.length, revision: 1 };
      }
      case "workboard.cards.decisions":
        return { cards: [], total: 0, truncated: false, revision: 1 };
      case "workboard.cards.detail":
        return detail("id" in params ? String(params.id) : "");
      case "workboard.cards.comment":
        return comment();
      case "workboard.cards.move":
        return move();
      default:
        throw new Error(method);
    }
  };
  const scope: AtlasScope = {
    agent: null,
    admin: false,
    allowed: [],
    base: "",
    fallback: "",
    spaceWrite: true,
    request,
  };
  const { container } = mountSolid(() => <AtlasSpace scope={scope} />);
  function control(selector: string) {
    const element = container.querySelector<HTMLElement>(selector);
    if (!element) {
      throw new Error("Missing control: " + selector);
    }
    return element;
  }
  const refresh = () => control(".as-headtools > button:last-child");
  const opened = (id: string) =>
    waitForSolid(() => expect(control(".as-card").dataset.detailId).toBe(id));
  async function open(id: string) {
    control('.as-row[data-node-id="' + id + '"]').click();
    await opened(id);
  }
  function review() {
    control('input[type="radio"]').click();
    flush();
    control(".as-decision .as-primary").click();
    flush();
    expect(control(".as-confirm").textContent).toContain("First");
  }
  await waitForSolid(() => expect(container.querySelectorAll(".as-row")).toHaveLength(2));
  return {
    a,
    b,
    catalog,
    detail,
    move,
    comment,
    container,
    control,
    refresh,
    open,
    opened,
    review,
  };
}

it("retires the reviewed answer before a refresh can replace the choices and revision", async () => {
  const app = await setup();
  await app.open("A");
  app.review();
  const next = createDeferred<unknown>();
  app.detail.mockImplementationOnce(() => next.promise);
  app.refresh().click();
  await waitForSolid(() => expect(app.detail).toHaveBeenCalledTimes(2));
  expect(app.container.querySelector(".as-confirm, .as-decision input")).toBeNull();
  next.resolve({
    card: { ...app.a, updatedAt: 8, choices: { structured: true, options: [{ label: "New" }] } },
    revision: 8,
  });
  await app.opened("A");
  expect(app.control(".as-decision").textContent).toContain("New");
  expect(app.control(".as-decision .as-primary").hasAttribute("disabled")).toBe(true);
  expect(app.comment).not.toHaveBeenCalled();
});

it.each(["success", "conflict"])(
  "keeps the new selection after a late move (%s)",
  async (result) => {
    const app = await setup();
    await app.open("A");
    app.review();
    const pending = createDeferred<unknown>();
    app.move.mockImplementationOnce(() => pending.promise);
    app.control(".as-confirm .as-danger").click();
    await waitForSolid(() => expect(app.move).toHaveBeenCalledOnce());
    await app.open("B");
    if (result === "success") {
      pending.resolve({ card: { ...app.a, status: "ready", labels: [], updatedAt: 4 } });
    } else {
      pending.reject(Object.assign(new Error("Conflict"), { code: "CONFLICT" }));
    }
    await waitForSolid(() => expect(app.refresh().hasAttribute("disabled")).toBe(false));
    expect(app.control(".as-card").dataset.detailId).toBe("B");
    expect(app.container.querySelector(".as-outcome")).toBeNull();
    expect(app.detail.mock.calls).toEqual([["A"], ["B"]]);
    await app.open("A");
    expect(app.control(".as-outcome").dataset.tone).toBe("partial");
    expect(app.control(".as-outcome").textContent).toContain("First");
    if (result === "conflict") {
      expect(app.control(".as-outcome").textContent).toContain("comment stands");
    }
    expect(app.comment).toHaveBeenCalledOnce();
    expect(app.move).toHaveBeenCalledOnce();
  },
);

it("follows a link beyond the search page once and records the real relation", async () => {
  const app = await setup();
  app.a.links = [{ type: "blocks", targetCardId: "B" }];
  const input = app.container.querySelector<HTMLInputElement>("#as-search-input")!;
  input.value = "Card A";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  app.control(".as-search button[type=submit]").click();
  await waitForSolid(() => expect(app.container.querySelectorAll(".as-row")).toHaveLength(1));
  await app.open("A");
  app.control(".as-linkbtn").click();
  await app.opened("B");
  expect(app.control(".as-path").textContent).toContain("blocks");
  expect(app.control(".as-card h2").textContent).toBe("Card B");
  expect(app.detail.mock.calls).toEqual([["A"], ["B"]]);
});

it.each(["link", "neighbor", "creator"])(
  "keeps the inverse relation in the path via %s",
  async (source) => {
    const app = await setup();
    if (source === "creator") {
      app.a.createdByCardId = "B";
    } else if (source === "link") {
      app.a.links = [{ type: "blocked_by", targetCardId: "B" }];
    } else {
      app.b.links = [{ type: "blocks", targetCardId: "A" }];
      // The initial index was already parsed. Load B's new outgoing edge before opening A.
      await app.open("B");
      app.control(".as-back").click();
      flush();
    }
    await app.open("A");
    app.control(".as-linkbtn").click();
    await app.opened("B");
    const inverse = source === "creator" ? "created by" : "blocked by";
    expect(app.control(".as-path").textContent).toContain(inverse);
    expect(app.container.textContent).toContain("Card A · " + inverse + " · this card");
  },
);

it("drops a removed edge when the catalog is refreshed after closing details", async () => {
  const app = await setup();
  app.a.links = [{ type: "blocks", targetCardId: "B" }];
  await app.open("A");
  expect(app.control(".as-card").textContent).toContain("Explicit neighbors");
  app.control(".as-back").click();
  flush();
  app.a.updatedAt++;
  app.a.links = [];
  app.refresh().click();
  await waitForSolid(() => expect(app.control(".as-metrics").textContent).toContain("2 reads"));
  await app.open("B");
  expect(app.control(".as-card").textContent).not.toContain("Explicit neighbors");
});

it("removes a deleted search result from the graph when the search is cleared", async () => {
  const app = await setup();
  const input = app.container.querySelector<HTMLInputElement>("#as-search-input")!;
  input.value = "Card A";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  app.control(".as-search button[type=submit]").click();
  await waitForSolid(() => expect(app.container.querySelectorAll(".as-row")).toHaveLength(1));
  await app.open("A");
  app.catalog.splice(0, 1);
  app.control(".as-search button[type=button]").click();
  await waitForSolid(() => {
    expect(app.container.querySelectorAll(".as-row")).toHaveLength(1);
    expect(app.control(".as-row").dataset.nodeId).toBe("B");
  });
});
