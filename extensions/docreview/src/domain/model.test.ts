import { describe, expect, it } from "vitest";
import { DocReviewError } from "../errors.js";
import { resolveAnchor, resolveTextQuoteAnchor } from "./anchors.js";
import {
  createAnnotation,
  countByTriage,
  editAnnotation,
  replyToAnnotation,
  setResolution,
  triageAnnotation,
} from "./annotations.js";
import { contributesToRevision, type Annotation } from "./model.js";
import { checkOffsetOrder, offsetMsAt, startReviewSession } from "./session.js";
import { createVerdict, parseDecision, unresolvedFrom } from "./verdict.js";

const QUOTE_HASH = "a".repeat(64);

function quoteAnnotation(
  overrides: Partial<Parameters<typeof createAnnotation>[0]> = {},
): Annotation {
  return createAnnotation({
    documentId: "doc_1",
    revisionId: "rev_original",
    tool: "highlight",
    anchor: { kind: "text-quote", quote: "Der Vertrag endet", fileSha256: QUOTE_HASH },
    body: "Frist pruefen",
    author: "agent",
    origin: "agent",
    via: "agent",
    offsetMs: 0,
    createdAt: "2026-12-11T10:00:00.000Z",
    ...overrides,
  });
}

describe("annotation model", () => {
  it("records origin, session offset and one creation history entry", () => {
    const annotation = quoteAnnotation();
    expect(annotation.origin).toBe("agent");
    expect(annotation.via).toBe("agent");
    expect(annotation.triage).toBe("pending");
    expect(annotation.resolution).toBe("open");
    expect(annotation.history).toHaveLength(1);
    expect(annotation.history[0]?.action).toBe("created");
  });

  it("refuses an unknown tool, a missing remark for a note, and a mismatched source", () => {
    expect(() => quoteAnnotation({ tool: "spray" as never })).toThrow(DocReviewError);
    expect(() => quoteAnnotation({ tool: "note", body: "   " })).toThrow(/remark text/);
    expect(() => quoteAnnotation({ origin: "agent", via: "ui" })).toThrow(/agent source/);
    expect(() => quoteAnnotation({ origin: "human", via: "agent" })).toThrow(/agent source/);
    expect(() => quoteAnnotation({ offsetMs: -5 })).toThrow(/session offset/);
  });

  it("refuses an anchor without a hint", () => {
    expect(() =>
      createAnnotation({
        documentId: "doc_1",
        revisionId: "rev_original",
        tool: "highlight",
        anchor: { kind: "pdf-rect", page: 1, rect: { x: 0, y: 0, width: 0, height: 10 } },
        author: "operator",
        origin: "human",
        via: "ui",
        offsetMs: 0,
      }),
    ).toThrow(/positive width/);
  });

  it("keeps provenance across triage and edit and appends history", () => {
    const original = quoteAnnotation();
    const accepted = triageAnnotation(original, {
      state: "accepted",
      by: "operator",
      origin: "human",
      at: "2026-12-11T10:05:00.000Z",
    });
    expect(original.triage).toBe("pending");
    expect(accepted.triage).toBe("accepted");
    expect(accepted.origin).toBe("agent");
    expect(accepted.history.map((entry) => entry.action)).toEqual(["created", "triaged"]);
    expect(contributesToRevisionGuard(accepted)).toBe(true);

    const edited = editAnnotation(accepted, {
      body: "Frist bis 31.12. pruefen",
      by: "operator",
      origin: "human",
      at: "2026-12-11T10:06:00.000Z",
    });
    expect(edited.triage).toBe("edited");
    expect(edited.author).toBe("agent");
    expect(edited.body).toBe("Frist bis 31.12. pruefen");
    expect(edited.history).toHaveLength(3);
    expect(edited.history[2]?.before).toMatchObject({ body: "Frist pruefen" });
    expect(accepted.body).toBe("Frist pruefen");
  });

  it("refuses a triage that repeats the current state", () => {
    const annotation = triageAnnotation(quoteAnnotation(), {
      state: "rejected",
      by: "operator",
      origin: "human",
    });
    expect(() =>
      triageAnnotation(annotation, { state: "rejected", by: "operator", origin: "human" }),
    ).toThrow(/already rejected/);
  });

  it("threads replies and resolves separately from triage", () => {
    const replied = replyToAnnotation(
      triageAnnotation(quoteAnnotation(), {
        state: "accepted",
        by: "operator",
        origin: "human",
      }),
      { author: "reviewer", origin: "human", body: "Sehe ich auch so", offsetMs: 45000 },
    );
    expect(replied.replies).toHaveLength(1);
    expect(replied.replies[0]?.body).toBe("Sehe ich auch so");
    expect(replied.triage).toBe("accepted");

    const resolved = setResolution(replied, {
      resolution: "done",
      by: "operator",
      origin: "human",
    });
    expect(resolved.resolution).toBe("done");
    expect(resolved.triage).toBe("accepted");
    expect(resolved.history.at(-1)?.action).toBe("resolved");
  });

  it("counts the triage states", () => {
    const pending = quoteAnnotation();
    const accepted = triageAnnotation(quoteAnnotation(), {
      state: "accepted",
      by: "op",
      origin: "human",
    });
    const rejected = triageAnnotation(quoteAnnotation(), {
      state: "rejected",
      by: "op",
      origin: "human",
    });
    expect(countByTriage([pending, accepted, rejected])).toEqual({
      pending: 1,
      accepted: 1,
      rejected: 1,
      edited: 0,
    });
  });
});

function contributesToRevisionGuard(annotation: Annotation): boolean {
  return contributesToRevision(annotation);
}

describe("anchors", () => {
  it("reports exact, moved, ambiguous and missing quotes", () => {
    const text = "Zeile eins\nDer Vertrag endet hier\nZeile drei\n";
    const anchor = {
      kind: "text-quote" as const,
      quote: "Der Vertrag endet hier",
      fileSha256: QUOTE_HASH,
    };
    expect(resolveTextQuoteAnchor(anchor, text, QUOTE_HASH).status).toBe("exact");
    const moved = resolveTextQuoteAnchor(
      { ...anchor, range: { start: 0, end: 10 } },
      text,
      QUOTE_HASH,
    );
    expect(moved.status).toBe("moved");
    expect(moved.range).toEqual({ start: 11, end: 33 });
    expect(resolveTextQuoteAnchor(anchor, `${text}${text}`).status).toBe("ambiguous");
    expect(resolveTextQuoteAnchor(anchor, "voellig anderer Text\n").status).toBe("missing");
  });

  it("matches across line endings but warns about the hash", () => {
    const anchor = {
      kind: "text-quote" as const,
      quote: "Zeile eins\nZeile zwei",
      fileSha256: QUOTE_HASH,
    };
    const windows = "Zeile eins\r\nZeile zwei\r\n";
    const resolution = resolveTextQuoteAnchor(anchor, windows, "b".repeat(64));
    expect(resolution.status).toBe("moved");
    expect(resolution.hashMatches).toBe(false);
  });

  it("treats a page rectangle as unresolved and an office range by hash", () => {
    expect(
      resolveAnchor({ kind: "pdf-rect", page: 3, rect: { x: 1, y: 2, width: 3, height: 4 } })
        .status,
    ).toBe("unresolved");
    expect(
      resolveAnchor(
        {
          kind: "office-range",
          part: "word/document.xml",
          start: 10,
          end: 20,
          fileSha256: QUOTE_HASH,
        },
        { text: "", sha256: QUOTE_HASH },
      ).status,
    ).toBe("exact");
    expect(
      resolveAnchor(
        {
          kind: "office-range",
          part: "word/document.xml",
          start: 10,
          end: 20,
          fileSha256: QUOTE_HASH,
        },
        { text: "", sha256: "c".repeat(64) },
      ).status,
    ).toBe("missing");
  });
});

describe("review session clock", () => {
  it("turns timestamps into monotonic session offsets", () => {
    const session = startReviewSession({
      documentId: "doc_1",
      revisionId: "rev_original",
      startedAt: "2026-12-11T10:00:00.000Z",
    });
    const annotations = [
      quoteAnnotation({ offsetMs: offsetMsAt(session, "2026-12-11T10:00:07.000Z") }),
      quoteAnnotation({ offsetMs: offsetMsAt(session, "2026-12-11T10:01:00.000Z") }),
    ];
    expect(annotations.map((annotation) => annotation.offsetMs)).toEqual([7000, 60000]);
    expect(checkOffsetOrder(annotations).monotonic).toBe(true);
    expect(
      checkOffsetOrder([annotations[1] as Annotation, annotations[0] as Annotation]).violations,
    ).toHaveLength(1);
    expect(offsetMsAt(session, "2026-12-11T09:59:00.000Z")).toBe(0);
  });
});

describe("verdict", () => {
  const annotations = [
    quoteAnnotation(),
    triageAnnotation(quoteAnnotation(), { state: "accepted", by: "op", origin: "human" }),
  ];

  it("accepts the four decisions and refuses everything else", () => {
    for (const decision of ["accept", "rework", "reject", "hold"] as const) {
      expect(parseDecision(decision)).toBe(decision);
    }
    for (const bad of [undefined, null, "", "accepted", 42, "ACCEPT"]) {
      expect(() => parseDecision(bad)).toThrow(DocReviewError);
    }
  });

  it("names the open annotations and demands acknowledgement for an accept", () => {
    // Triage and resolution are separate axes: judging a remark does not resolve it.
    expect(unresolvedFrom(annotations)).toHaveLength(2);
    expect(() =>
      createVerdict({
        decision: "accept",
        documentHashes: { "paper.md": QUOTE_HASH },
        decidedBy: "operator",
        annotations,
      }),
    ).toThrow(/open annotation/);
    const accepted = createVerdict({
      decision: "accept",
      documentHashes: { "paper.md": QUOTE_HASH },
      decidedBy: "operator",
      annotations,
      acknowledgedOpenAnnotations: true,
    });
    expect(accepted.unresolvedAnnotationIds).toHaveLength(2);
    expect(accepted.acknowledgedOpenAnnotations).toBe(true);
  });

  it("refuses a verdict without a decider or without document hashes", () => {
    expect(() =>
      createVerdict({
        decision: "hold",
        documentHashes: { a: QUOTE_HASH },
        decidedBy: "  ",
        annotations,
      }),
    ).toThrow(/who decided/);
    expect(() =>
      createVerdict({ decision: "hold", documentHashes: {}, decidedBy: "operator", annotations }),
    ).toThrow(/hash of every document/);
    expect(() =>
      createVerdict({
        decision: "hold",
        documentHashes: "nope",
        decidedBy: "operator",
        annotations,
      }),
    ).toThrow(/hash of every document/);
  });
});
