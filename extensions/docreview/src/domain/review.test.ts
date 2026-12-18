import { describe, expect, it } from "vitest";
import { DocReviewError } from "../errors.js";
import { createAnnotation, triageAnnotation } from "./annotations.js";
import type { Annotation } from "./model.js";
import {
  assertDeliveryConfirmed,
  buildFeedbackText,
  planDelivery,
  renderReviewMarkdown,
} from "./review.js";
import { alignSpeechToMarks, type SpeechSegment } from "./speech.js";

function annotation(body: string, triage: "pending" | "accepted" | "rejected"): Annotation {
  const created = createAnnotation({
    documentId: "doc_1",
    revisionId: "rev_original",
    tool: "note",
    anchor: { kind: "text-quote", quote: body.slice(0, 8), fileSha256: "d".repeat(64) },
    body,
    author: "agent",
    origin: "agent",
    via: "agent",
    offsetMs: 0,
  });
  return triage === "pending"
    ? created
    : triageAnnotation(created, { state: triage, by: "operator", origin: "human" });
}

describe("speech alignment", () => {
  const segments: SpeechSegment[] = [
    { index: 0, text: "Der Vertrag endet im Maerz.", startMs: 0, endMs: 3000 },
    {
      index: 1,
      text: "Bitte die Frist pruefen.",
      startMs: 4000,
      endMs: 8000,
      words: [
        { text: "Bitte", startMs: 4000, endMs: 4500 },
        { text: "die", startMs: 4500, endMs: 4800 },
        { text: "Frist", startMs: 4800, endMs: 5300 },
        { text: "pruefen", startMs: 5300, endMs: 8000 },
      ],
    },
  ];

  it("prefers word timestamps", () => {
    const alignment = alignSpeechToMarks({
      segments,
      marks: [{ annotationId: "ann_1", offsetMs: 4100 }],
    });
    expect(alignment.granularity).toBe("word");
    expect(alignment.links).toHaveLength(1);
    expect(alignment.links[0]?.method).toBe("word");
    expect(alignment.links[0]?.text).toBe("die Frist pruefen");
  });

  it("falls back to segments", () => {
    const withoutWords: SpeechSegment[] = [
      { index: 0, text: "Der Vertrag endet im Maerz.", startMs: 0, endMs: 3000 },
      { index: 1, text: "Bitte die Frist pruefen.", startMs: 4000, endMs: 8000 },
    ];
    const alignment = alignSpeechToMarks({
      segments: withoutWords,
      marks: [{ annotationId: "ann_1", offsetMs: 4100 }],
    });
    expect(alignment.granularity).toBe("segment");
    expect(alignment.links[0]?.segmentIndex).toBe(1);
    expect(alignment.links[0]?.text).toBe("Bitte die Frist pruefen.");
  });

  it("claims nothing when the transcript carries no timestamps", () => {
    const alignment = alignSpeechToMarks({
      segments: [{ index: 0, text: "ohne Zeitmarken" }],
      marks: [
        { annotationId: "ann_1", offsetMs: 0 },
        { annotationId: "ann_2", offsetMs: 9000 },
      ],
    });
    expect(alignment.granularity).toBeNull();
    expect(alignment.links).toEqual([]);
    expect(alignment.unmapped).toEqual(["ann_1", "ann_2"]);
    expect(alignment.notes[0]).toMatch(/no usable timestamps/);
  });

  it("keeps marks without speech in their window unmapped", () => {
    const alignment = alignSpeechToMarks({
      segments,
      marks: [{ annotationId: "ann_1", offsetMs: 60000 }],
      windowMs: 1000,
    });
    expect(alignment.unmapped).toEqual(["ann_1"]);
    expect(alignment.notes.join(" ")).toMatch(/no speech in their window/);
  });
});

describe("review export, feedback and delivery", () => {
  const accepted = annotation("Frist auf den 31.12. setzen", "accepted");
  const rejected = annotation("Absatz streichen", "rejected");
  const pending = annotation("Titel kuerzen", "pending");

  it("puts accepted remarks into the revision section and rejected ones only into the protocol", () => {
    const markdown = renderReviewMarkdown({
      document: { id: "doc_1", name: "paper.md", format: "markdown", sha256: "e".repeat(64) },
      revisionId: "rev_original",
      annotations: [accepted, rejected, pending],
      revisions: [],
    });
    expect(markdown).toContain("## Uebernommene Aenderungen");
    expect(markdown).toContain("Frist auf den 31.12. setzen");
    expect(markdown).toContain("## Verworfene Vermerke (nur Protokoll)");
    expect(markdown).toContain("Absatz streichen");
    expect(markdown).toContain("## Offene Vermerke");
  });

  it("builds an editable feedback text", () => {
    const text = buildFeedbackText({
      documentName: "paper.md",
      decision: "rework",
      annotations: [accepted, rejected, pending],
      note: "Bitte die Fristen nachziehen.",
    });
    expect(text).toContain("Ergebnis: rework");
    expect(text).toContain("Uebernommen: 1");
    expect(text).toContain("Verworfen: 1");
    expect(text).toContain("Offen geblieben: 1");
    expect(text).toContain("Bitte die Fristen nachziehen.");
  });

  it("blocks recipients without a route and requires a confirmation", () => {
    const plan = planDelivery({
      recipients: [
        { channel: "webchat", address: "operator" },
        { channel: "carrier-pigeon", address: "somewhere" },
      ],
      feedbackText: "text",
      attachments: [{ name: "paper.md" }],
      supportedChannels: ["webchat"],
    });
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.items).toHaveLength(1);
    expect(plan.blocked[0]).toMatch(/carrier-pigeon/);
    expect(() => assertDeliveryConfirmed({ confirmed: false })).toThrow(DocReviewError);
    expect(() => assertDeliveryConfirmed({ confirmed: true })).not.toThrow();
  });
});
