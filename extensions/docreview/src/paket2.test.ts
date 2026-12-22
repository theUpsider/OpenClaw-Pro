import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mailDraftOf, type FeedbackPorts } from "./lifecycle.js";
import { createDocReviewService } from "./service.js";

const encoder = new TextEncoder();
let root: string;
let clock: Date;

function setup(wakes: { sessionKey: string; text: string }[] = []) {
  const feedback: FeedbackPorts = {
    async wake(input) {
      wakes.push({ sessionKey: input.sessionKey, text: input.text });
    },
    async sessionExists() {
      return true;
    },
  };
  return createDocReviewService({
    dataDir: root,
    fileRoots: [root],
    now: () => clock,
    preAnnotation: {
      enabled: false,
      fallbackModels: [],
      thinking: "off",
      maxChars: 1,
      maxSuggestions: 1,
      timeoutSeconds: 1,
      onRevision: false,
    },
    feedback,
  });
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-p2-"));
  clock = new Date("2026-12-22T10:00:00.000Z");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("one document in several formats", () => {
  it("lists one row with a format switch and decides both formats with one feedback", async () => {
    const wakes: { sessionKey: string; text: string }[] = [];
    const svc = setup(wakes);
    await svc.init();
    const origin = { agentId: "writer", sessionKey: "agent:writer:chat" };
    const pdf = await svc
      .ingestBytesIdempotent({
        name: "01-Mietvertrag.pdf",
        bytes: encoder.encode("%PDF-1.4\n%%EOF\n"),
        reference: "chat:pdf",
        origin,
      })
      .catch(() => undefined);
    const text = await svc.ingestBytesIdempotent({
      name: "01-Mietvertrag.md",
      bytes: encoder.encode("# Mietvertrag\n"),
      reference: "chat:md",
      origin,
    });
    const other = await svc.ingestBytesIdempotent({
      name: "01-Mietvertrag.txt",
      bytes: encoder.encode("Mietvertrag\n"),
      reference: "chat:txt",
      origin,
    });
    const rows = await svc.listDocuments();
    const primary = rows.find((row) => !row.siblingOf)!;
    expect(primary.formats?.map((member) => member.format)).toEqual(
      pdf ? ["markdown", "text", "pdf"] : ["markdown", "text"],
    );
    expect(rows.filter((row) => row.siblingOf).every((row) => row.siblingOf === primary.id)).toBe(
      true,
    );
    await svc.accept({ documentId: text.document.id });
    expect((await svc.reviewStatus(other.document.id)).state).toBe("accepted");
    clock = new Date(clock.getTime() + 61_000);
    await svc.deliverFeedback();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.text).toContain("01-Mietvertrag.txt");
    await svc.withdraw({ documentId: text.document.id }).catch(() => undefined);
  });
});

describe("mail draft release", () => {
  it("detects recipients and subject at the top", () => {
    expect(mailDraftOf("**An:** Team Nord, Team Sued\nBetreff: Termin\n\nHallo")).toEqual({
      to: ["Team Nord", "Team Sued"],
      subject: "Termin",
    });
    // Underscores in a recipient stay exactly as written (review P1).
    expect(mailDraftOf("An: team_nord_ost\nBetreff: x")?.to).toEqual(["team_nord_ost"]);
    expect(mailDraftOf("# Bericht\nText")).toBeUndefined();
  });

  it("hands a release bound to the sha256 to main and accepts only that text as sent", async () => {
    const wakes: { sessionKey: string; text: string }[] = [];
    const svc = setup(wakes);
    await svc.init();
    const { document, revision } = await svc.ingestBytesIdempotent({
      name: "antwort.md",
      bytes: encoder.encode("An: Kundin Beispiel\nBetreff: Angebot\n\nGuten Tag"),
      reference: "chat:mail",
      origin: { agentId: "writer", sessionKey: "agent:writer:chat" },
    });
    const rows = await svc.listDocuments();
    expect(rows[0]?.mail).toEqual({ to: ["Kundin Beispiel"], subject: "Angebot" });
    await expect(
      svc.release({ documentId: document.id, revisionId: revision.id, sha256: "0".repeat(64) }),
    ).rejects.toThrow(/changed since you opened it/u);
    const released = await svc.release({
      documentId: document.id,
      revisionId: revision.id,
      sha256: revision.sha256,
    });
    // Releasing again is a no-op: one instruction to main, not two (review P1).
    await svc.release({
      documentId: document.id,
      revisionId: revision.id,
      sha256: revision.sha256,
    });
    expect(released.status).toMatchObject({
      state: "released",
      release: { sha256: revision.sha256 },
    });
    clock = new Date(clock.getTime() + 61_000);
    await svc.deliverFeedback();
    expect(wakes.map((wake) => wake.sessionKey)).toEqual(["agent:main:main"]);
    expect(wakes[0]?.text).toContain(revision.sha256);
    expect(wakes[0]?.text).toContain("Kundin Beispiel");
    await expect(
      svc.confirmSent({ documentId: document.id, sha256: "0".repeat(64) }),
    ).rejects.toThrow(/no valid release/u);
    const sent = await svc.confirmSent({ documentId: document.id, sha256: revision.sha256 });
    expect(sent.status).toMatchObject({ state: "accepted", verdict: { note: "Gesendet" } });
  });

  it("voids the release when the text changes afterwards", async () => {
    const wakes: { sessionKey: string; text: string }[] = [];
    const svc = setup(wakes);
    await svc.init();
    const first = await svc.ingestBytesIdempotent({
      name: "antwort.md",
      bytes: encoder.encode("An: Kundin Beispiel\nBetreff: Angebot\n\nGuten Tag"),
      reference: "chat:mail",
    });
    await svc.release({
      documentId: first.document.id,
      revisionId: first.revision.id,
      sha256: first.revision.sha256,
    });
    const changed = await svc.ingestBytesIdempotent({
      name: "antwort.md",
      bytes: encoder.encode("An: Kundin Beispiel\nBetreff: Angebot\n\nGuten Abend"),
      reference: "chat:mail",
    });
    expect((await svc.reviewStatus(first.document.id)).state).not.toBe("released");
    await expect(
      svc.confirmSent({ documentId: first.document.id, sha256: first.revision.sha256 }),
    ).rejects.toThrow(/no valid release/u);
    expect(changed.document.id).toBe(first.document.id);
    // The handover still waiting in the grace period is dropped, main hears nothing.
    clock = new Date(clock.getTime() + 61_000);
    await svc.deliverFeedback();
    expect(wakes).toHaveLength(0);
  });
});
