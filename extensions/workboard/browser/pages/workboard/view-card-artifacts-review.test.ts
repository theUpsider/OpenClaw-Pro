// Card artifacts/attachments rows: the named OpenReview link state must survive the
// browser card normalization and then render as an "Open in OpenReview" link only for an
// ingested, safe deep link; a skipped or failed state stays visible with its reason.
import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import type { WorkboardAttachment } from "@openclaw/workboard-contract";
import { render } from "@solidjs/web";
import { createComponent } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeCardPayload } from "../../lib/workboard/normalization.ts";
import { createWorkboardCard } from "../../lib/workboard/test/index-helpers.ts";
import type { WorkboardCard } from "../../lib/workboard/types.ts";
import { CardArtifacts } from "./view-card-artifacts.tsx";

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    dispose();
  }
});

function attachment(overrides: Partial<WorkboardAttachment> = {}): WorkboardAttachment {
  return {
    id: "att-1",
    cardId: "card-1",
    createdAt: 1,
    fileName: "notes.md",
    byteSize: 2048,
    ...overrides,
  };
}

// Feed each test the payload shape the Gateway sends through the same normalizer the page
// uses: a review field the normalizer strips must fail the row assertions below.
function loadCard(metadata: unknown): WorkboardCard {
  return normalizeCardPayload({
    card: { ...createWorkboardCard(), metadata },
  });
}

function mount(card: WorkboardCard): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  disposers.push(
    render(
      () =>
        createComponent(CardArtifacts, {
          card,
          onNavigate: () => undefined,
          workboard: { client: null, canWrite: false },
        }),
      container,
    ),
  );
  return container;
}

function row(container: HTMLElement, label: string): HTMLElement {
  return expectDefined(
    [...container.querySelectorAll<HTMLElement>(".workboard-artifacts__row")].find((candidate) =>
      candidate.textContent?.includes(label),
    ),
    label,
  );
}

describe("CardArtifacts OpenReview state", () => {
  it("keeps an attachment's and an artifact's review link through normalization and opens it in a new tab", () => {
    const artifactReview = {
      state: "ingested",
      documentId: "doc_2",
      link: "/plugins/docreview?documentId=doc_2",
    };
    const card = loadCard({
      attachments: [
        attachment({
          review: {
            state: "ingested",
            documentId: "doc_1",
            link: "/openreview?p.documentId=doc_1",
          },
        }),
      ],
      artifacts: [
        {
          id: "artifact-1",
          createdAt: 1,
          label: "report",
          path: "/vault/report.md",
          review: artifactReview,
        },
      ],
    });
    expect(card.metadata?.attachments?.[0]?.review).toEqual({
      state: "ingested",
      documentId: "doc_1",
      link: "/openreview?p.documentId=doc_1",
    });
    expect(card.metadata?.artifacts?.[0]?.review).toEqual(artifactReview);
    const container = mount(card);
    for (const [label, href] of [
      ["notes.md", "/openreview?p.documentId=doc_1"],
      ["report", "/plugins/docreview?documentId=doc_2"],
    ] as const) {
      const link = expectDefined(
        [...row(container, label).querySelectorAll<HTMLAnchorElement>("a")].find(
          (candidate) => candidate.textContent?.trim() === "Open in OpenReview",
        ),
        `${label} review link`,
      );
      expect(link.getAttribute("href")).toBe(href);
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }
  });

  it("shows the named state with its reason for skipped and failed files", () => {
    const container = mount(
      loadCard({
        attachments: [
          attachment({
            id: "att-skipped",
            fileName: "shot.png",
            review: { state: "skipped", detail: "no reader for .png" },
          }),
          attachment({
            id: "att-error",
            fileName: "contract.md",
            review: { state: "error", detail: "gateway offline" },
          }),
        ],
      }),
    );
    const skipped = expectDefined(
      row(container, "shot.png").querySelector<HTMLElement>(".workboard-artifacts__review-state"),
      "skipped state",
    );
    expect(skipped.textContent).toBe("Not reviewable: no reader for .png");
    expect(row(container, "shot.png").querySelector("a[target='_blank']")).toBeNull();
    const failed = expectDefined(
      row(container, "contract.md").querySelector<HTMLElement>(
        ".workboard-artifacts__review-state",
      ),
      "error state",
    );
    expect(failed.textContent).toBe("Review link failed: gateway offline");
  });

  it("keeps an unsafe stored link as data and never renders it as an anchor", () => {
    const card = loadCard({
      attachments: [
        attachment({
          review: { state: "ingested", documentId: "doc_1", link: "javascript:alert(1)" },
        }),
      ],
    });
    expect(card.metadata?.attachments?.[0]?.review?.link).toBe("javascript:alert(1)");
    const rendered = row(mount(card), "notes.md");
    expect(rendered.querySelector("a")).toBeNull();
  });

  it("drops a malformed review state without dropping the row", () => {
    const card = loadCard({
      attachments: [
        {
          ...attachment({ fileName: "broken.md" }),
          review: { state: "pending", detail: "unknown state" },
        },
      ],
    });
    expect(card.metadata?.attachments?.[0]?.review).toBeUndefined();
    const rendered = row(mount(card), "broken.md");
    expect(rendered.querySelector(".workboard-artifacts__review-state")).toBeNull();
    expect(rendered.querySelector("a")).toBeNull();
  });

  it("renders nothing extra for a row the sync has not looked at", () => {
    const rendered = row(mount(loadCard({ attachments: [attachment()] })), "notes.md");
    expect(rendered.querySelector(".workboard-artifacts__review-state")).toBeNull();
    expect(
      [...rendered.querySelectorAll("a")].some(
        (candidate) => candidate.textContent?.trim() === "Open in OpenReview",
      ),
    ).toBe(false);
  });
});
