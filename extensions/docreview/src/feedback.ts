// Durable outbox for the reviewer's result. One file per delivery under <root>/outbox; the
// id is derived from the document, the event and the revision, so recording the same event
// twice never creates a second delivery. A delivery waits a short grace period (Ctrl+Z
// withdraws it without any message), then the sender books it; failures retry with backoff
// and survive a Gateway restart because the file is the truth, not the timer.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { docReviewErrorMessage } from "./errors.js";
import { sha256Hex } from "./hash.js";

export const FEEDBACK_OUTCOMES = ["accepted", "returned", "reopened", "release"] as const;
export type FeedbackOutcome = (typeof FEEDBACK_OUTCOMES)[number];

export type FeedbackState = "pending" | "sending" | "delivered" | "failed" | "cancelled";

export type FeedbackRecord = {
  id: string;
  documentId: string;
  outcome: FeedbackOutcome;
  revisionId: string;
  /** The verdict this delivery reports (accept/return); a withdrawn verdict cancels it. */
  verdictAt?: string;
  reason?: string;
  createdAt: string;
  /** Not sent before this time: the window in which the reviewer can still undo. */
  notBefore: string;
  state: FeedbackState;
  attempts: number;
  nextAttemptAt: string;
  lastError?: string;
  deliveredAt?: string;
  /** Steps already done, so a retry skips them. */
  steps: { card?: boolean; wake?: boolean };
  /** Set by the sender when the event is no longer current: nothing was sent. */
  superseded?: string;
  /** Where it went, for the UI line "Ersteller informiert". */
  target?: { kind: "card" | "session"; cardId?: string; sessionKey?: string; agentId?: string };
  detail?: string;
};

/** Books one delivery; throws to retry. Receives the record to update `steps`/`target`. */
export type FeedbackSender = (record: FeedbackRecord, save: () => Promise<void>) => Promise<void>;

const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000];
const MAX_ATTEMPTS = 8;
const CLAIM_STALE_MS = 10 * 60_000;

export function feedbackId(input: {
  documentId: string;
  outcome: FeedbackOutcome;
  revisionId: string;
  eventAt: string;
}): string {
  return `fb_${sha256Hex(JSON.stringify([input.documentId, input.outcome, input.revisionId, input.eventAt])).slice(0, 24)}`;
}

export class FeedbackOutbox {
  private readonly dir: string;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private sender?: FeedbackSender;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: { root: string; now: () => Date; log: (message: string) => void }) {
    this.dir = path.join(options.root, "outbox");
    this.now = options.now;
    this.log = options.log;
  }

  setSender(sender: FeedbackSender | undefined): void {
    this.sender = sender;
  }

  private file(id: string): string {
    if (!/^fb_[a-f0-9]+$/u.test(id)) {
      throw new Error(`invalid delivery id ${id}`);
    }
    return path.join(this.dir, `${id}.json`);
  }

  private async write(record: FeedbackRecord): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = this.file(record.id);
    const temporary = `${target}.tmp-${randomUUID()}`;
    await fs.writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, target);
  }

  async read(id: string): Promise<FeedbackRecord | undefined> {
    const raw = await fs.readFile(this.file(id), "utf8").catch(() => undefined);
    return raw === undefined ? undefined : (JSON.parse(raw) as FeedbackRecord);
  }

  async all(): Promise<FeedbackRecord[]> {
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    const records: FeedbackRecord[] = [];
    for (const name of names) {
      if (!/^fb_[a-f0-9]+\.json$/u.test(name)) {
        continue;
      }
      const record = await this.read(name.slice(0, -5)).catch(() => undefined);
      if (record) {
        records.push(record);
      }
    }
    return records.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async forDocument(documentId: string): Promise<FeedbackRecord[]> {
    return (await this.all()).filter((record) => record.documentId === documentId);
  }

  /** Records a delivery once; an existing record with this id is returned unchanged. */
  async enqueue(
    input: Omit<FeedbackRecord, "state" | "attempts" | "nextAttemptAt" | "steps" | "createdAt"> & {
      graceMs: number;
    },
  ): Promise<FeedbackRecord> {
    const existing = await this.read(input.id);
    if (existing) {
      return existing;
    }
    const now = this.now();
    const { graceMs, ...rest } = input;
    const notBefore = new Date(now.getTime() + graceMs).toISOString();
    const record: FeedbackRecord = {
      ...rest,
      createdAt: now.toISOString(),
      notBefore,
      state: "pending",
      attempts: 0,
      nextAttemptAt: notBefore,
      steps: {},
    };
    await this.write(record);
    return record;
  }

  /** Withdraws a delivery that has not started; returns false once anything was sent. */
  async cancel(id: string): Promise<boolean> {
    await this.running;
    const record = await this.read(id);
    if (!record || record.state !== "pending" || record.attempts > 0 || record.steps.card) {
      return false;
    }
    await this.write({ ...record, state: "cancelled" });
    return true;
  }

  /** "Erneut senden": a failed delivery is due again now. */
  async retry(id: string): Promise<FeedbackRecord | undefined> {
    const record = await this.read(id);
    if (!record || (record.state !== "failed" && record.state !== "pending")) {
      return record;
    }
    const next: FeedbackRecord = {
      ...record,
      state: "pending",
      nextAttemptAt: this.now().toISOString(),
      attempts: Math.min(record.attempts, MAX_ATTEMPTS - 1),
    };
    await this.write(next);
    void this.tick();
    return next;
  }

  /** Sends every due delivery once; concurrent calls share one pass. */
  tick(): Promise<void> {
    if (!this.running) {
      this.running = this.pass().finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  private async pass(): Promise<void> {
    const sender = this.sender;
    if (!sender) {
      return;
    }
    const now = this.now().getTime();
    for (const stored of await this.all()) {
      // A delivery interrupted mid-send is due again; its finished steps are kept.
      if (stored.state !== "pending" && stored.state !== "sending") {
        continue;
      }
      if (Date.parse(stored.nextAttemptAt) > now || Date.parse(stored.notBefore) > now) {
        continue;
      }
      // Two service instances can overlap for a moment (plugin reload): the delivery is
      // claimed with an exclusive file, and its record is read again under that claim.
      const claim = await this.claim(stored.id);
      if (!claim) {
        continue;
      }
      const fresh = await this.read(stored.id);
      if (!fresh || (fresh.state !== "pending" && fresh.state !== "sending")) {
        await claim();
        continue;
      }
      const record: FeedbackRecord = { ...fresh, state: "sending", attempts: fresh.attempts + 1 };
      await this.write(record);
      try {
        await sender(record, () => this.write(record));
        if (record.superseded) {
          record.state = "cancelled";
        } else {
          record.state = "delivered";
          record.deliveredAt = this.now().toISOString();
        }
        delete record.lastError;
      } catch (error) {
        const message = docReviewErrorMessage(error);
        record.lastError = message;
        if (record.attempts >= MAX_ATTEMPTS) {
          record.state = "failed";
        } else {
          record.state = "pending";
          const delay = RETRY_DELAYS_MS[Math.min(record.attempts - 1, RETRY_DELAYS_MS.length - 1)]!;
          record.nextAttemptAt = new Date(this.now().getTime() + delay).toISOString();
        }
        this.log(`feedback ${record.id} for ${record.documentId} not delivered: ${message}`);
      }
      await this.write(record);
      await claim();
    }
  }

  /** An exclusive claim on one delivery; a claim older than ten minutes is stale. */
  private async claim(id: string): Promise<(() => Promise<void>) | undefined> {
    const file = `${this.file(id)}.claim`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await fs.open(file, "wx", 0o600);
        await handle.writeFile(`${process.pid}\n`);
        await handle.close();
        return () => fs.rm(file, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
        const stat = await fs.stat(file).catch(() => undefined);
        if (!stat || Date.now() - stat.mtimeMs < CLAIM_STALE_MS) {
          return undefined;
        }
        await fs.rm(file, { force: true });
      }
    }
    return undefined;
  }

  start(
    intervalMs: number,
    wrap: (run: () => Promise<void>) => Promise<void> = (run) => run(),
  ): void {
    this.stop();
    void wrap(() => this.tick());
    this.timer = setInterval(() => {
      void wrap(() => this.tick()).catch((error: unknown) =>
        this.log(`feedback outbox pass failed: ${docReviewErrorMessage(error)}`),
      );
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

/** The UI line under a document: who was told, when, or what failed. */
export type FeedbackSummary = {
  id: string;
  outcome: FeedbackOutcome;
  state: FeedbackState;
  notBefore: string;
  deliveredAt?: string;
  lastError?: string;
  attempts: number;
  target?: FeedbackRecord["target"];
};

export function summarizeFeedback(records: readonly FeedbackRecord[]): FeedbackSummary | undefined {
  const latest = records.findLast((record) => record.state !== "cancelled");
  if (!latest) {
    return undefined;
  }
  return {
    id: latest.id,
    outcome: latest.outcome,
    state: latest.state,
    notBefore: latest.notBefore,
    attempts: latest.attempts,
    ...(latest.deliveredAt ? { deliveredAt: latest.deliveredAt } : {}),
    ...(latest.lastError ? { lastError: latest.lastError } : {}),
    ...(latest.target ? { target: latest.target } : {}),
  };
}
