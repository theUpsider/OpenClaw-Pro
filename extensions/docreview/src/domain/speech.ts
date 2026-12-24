import { DocReviewError } from "../errors.js";

export type SpeechWord = { text: string; startMs: number; endMs: number };

export type SpeechSegment = {
  index: number;
  text: string;
  startMs?: number;
  endMs?: number;
  words?: SpeechWord[];
};

export type SpeechGranularity = "word" | "segment";

export type SpeechMarkRef = { annotationId: string; offsetMs: number };

export type SpeechLink = {
  annotationId: string;
  segmentIndex: number;
  startMs: number;
  endMs: number;
  text: string;
  method: SpeechGranularity;
};

export type SpeechAlignment = {
  /** `null` means: the transcript had no timestamps, so nothing is claimed. */
  granularity: SpeechGranularity | null;
  links: SpeechLink[];
  unmapped: string[];
  notes: string[];
};

export const SPEECH_MODES = ["off", "dictation", "session"] as const;
/**
 * `dictation` records one remark at a time while a mark is placed; `session` records the
 * whole review and aligns the transcript to the marks afterwards. `off` leaves the
 * document without a speech track.
 */
export type SpeechMode = (typeof SPEECH_MODES)[number];

export function parseSpeechMode(value: unknown): SpeechMode | undefined {
  return typeof value === "string" && (SPEECH_MODES as readonly string[]).includes(value)
    ? (value as SpeechMode)
    : undefined;
}

export const DEFAULT_ALIGNMENT_WINDOW_MS = 12_000;

/**
 * Maps spoken sentences onto annotations. Word timestamps are the target
 * (`verbose_json` / `timestamp_granularities=word` on the whisper endpoint), a
 * segment timestamp is the fallback. A transcript without timestamps produces an
 * empty mapping and a named note — never a guessed assignment.
 */
export function alignSpeechToMarks(input: {
  segments: readonly SpeechSegment[];
  marks: readonly SpeechMarkRef[];
  granularity?: SpeechGranularity;
  windowMs?: number;
}): SpeechAlignment {
  const windowMs = input.windowMs ?? DEFAULT_ALIGNMENT_WINDOW_MS;
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new DocReviewError(
      "invalid-input",
      "the alignment window must be a positive number of milliseconds",
    );
  }
  const hasWords = input.segments.some((segment) => (segment.words?.length ?? 0) > 0);
  const hasSegments = input.segments.some(
    (segment) => segment.startMs !== undefined && segment.endMs !== undefined,
  );
  const requested = input.granularity ?? (hasWords ? "word" : hasSegments ? "segment" : undefined);
  if (
    !requested ||
    (requested === "word" && !hasWords) ||
    (requested === "segment" && !hasSegments)
  ) {
    return {
      granularity: null,
      links: [],
      unmapped: input.marks.map((mark) => mark.annotationId),
      notes: [
        "the transcript carries no usable timestamps, so no sentence is claimed to belong to a mark",
      ],
    };
  }
  const links: SpeechLink[] = [];
  const unmapped: string[] = [];
  const segmentUse = new Map<number, number>();
  for (const mark of input.marks) {
    if (!Number.isInteger(mark.offsetMs) || mark.offsetMs < 0) {
      throw new DocReviewError("invalid-input", "a mark needs its non-negative session offset");
    }
    const from = mark.offsetMs;
    const to = from + windowMs;
    if (requested === "word") {
      const words: SpeechWord[] = [];
      let segmentIndex = -1;
      for (const segment of input.segments) {
        for (const word of segment.words ?? []) {
          if (word.startMs >= from && word.startMs < to) {
            words.push(word);
            if (segmentIndex < 0) {
              segmentIndex = segment.index;
            }
          }
        }
      }
      const first = words[0];
      const last = words[words.length - 1];
      if (!first || !last) {
        unmapped.push(mark.annotationId);
        continue;
      }
      links.push({
        annotationId: mark.annotationId,
        segmentIndex,
        startMs: first.startMs,
        endMs: last.endMs,
        text: words.map((word) => word.text).join(" "),
        method: "word",
      });
      continue;
    }
    const hit = input.segments.find(
      (segment) =>
        segment.startMs !== undefined &&
        segment.endMs !== undefined &&
        segment.endMs > from &&
        segment.startMs < to,
    );
    if (!hit || hit.startMs === undefined || hit.endMs === undefined) {
      unmapped.push(mark.annotationId);
      continue;
    }
    links.push({
      annotationId: mark.annotationId,
      segmentIndex: hit.index,
      startMs: hit.startMs,
      endMs: hit.endMs,
      text: hit.text,
      method: "segment",
    });
    segmentUse.set(hit.index, (segmentUse.get(hit.index) ?? 0) + 1);
  }
  const notes: string[] = [];
  const shared = [...segmentUse.entries()].filter(([, count]) => count > 1).map(([index]) => index);
  if (shared.length > 0) {
    notes.push(
      `segment(s) ${shared.join(", ")} landed in the window of more than one mark; each mark keeps its own copy`,
    );
  }
  if (unmapped.length > 0) {
    notes.push(`${unmapped.length} mark(s) had no speech in their window`);
  }
  return { granularity: requested, links, unmapped, notes };
}

const TIMESTAMP_MARKER =
  /\[\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?\]/g;

const DEBRIS_WORDS: ReadonlySet<string> = new Set([
  "um",
  "uhm",
  "uh",
  "er",
  "erm",
  "ah",
  "eh",
  "m",
  "hm",
  "mhm",
  "oh",
  "äh",
  "ähm",
  "öh",
  "aeh",
  "aehm",
  "oeh",
  "und",
  "also",
  "nicht",
  "so",
  "der",
  "die",
  "das",
  "den",
  "dem",
  "des",
  "ein",
  "eine",
  "einen",
  "the",
  "a",
  "an",
  "and",
]);

// "so nicht" or "das nicht" rejects the marked passage, so it is a remark, not debris.
const REJECTABLE: ReadonlySet<string> = new Set(["so", "der", "die", "das", "den", "dem"]);

export function stripTimestampMarkers(text: string): string {
  return text.replace(TIMESTAMP_MARKER, " ").replace(/\s+/g, " ").trim();
}

export function isSpeechDebris(text: string): boolean {
  const words: string[] =
    stripTimestampMarkers(text)
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.includes("nicht") && words.some((word) => REJECTABLE.has(word))) {
    return false;
  }
  return words.every((word) => DEBRIS_WORDS.has(word.replace(/(.)\1+/gu, "$1")));
}
