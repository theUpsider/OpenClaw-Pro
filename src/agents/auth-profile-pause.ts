import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolveStateDir } from "../config/state-dir.js";
import { withFileLock } from "../infra/file-lock.js";
import { readJsonSync, writeJson } from "../infra/json-files.js";

const pauseSchema = z
  .object({
    profileId: z.string().trim().min(1),
    id: z.string().min(1),
    reason: z.string().optional(),
    until: z.number().int().positive().optional(),
    automation: z
      .object({ jobId: z.string().trim().min(1), after: z.number().int().positive() })
      .optional(),
    trigger: z.string().trim().min(1).optional(),
    quota: z
      .object({ op: z.enum(["<", "<=", ">", ">="]), percent: z.number().min(0).max(100) })
      .optional(),
    lastCheck: z.number().optional(),
    failed: z.boolean().optional(),
  })
  .refine(
    (row) =>
      [row.until, row.trigger, row.quota, row.automation].filter((value) => value !== undefined)
        .length === 1,
    "Specify exactly one resume condition",
  );

export type ProfilePause = z.infer<typeof pauseSchema>;
const pauseFile = () => path.join(resolveStateDir(), "auth-profile-pauses.json");
const rowsSchema = z.array(pauseSchema);
let cache: { file: string; ino: number; ctime: number; rows: ProfilePause[] } | undefined;

function readRows(file: string) {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) {
    cache = undefined;
    return [];
  }
  if (cache?.file === file && cache.ino === stat.ino && cache.ctime === stat.ctimeMs) {
    return cache.rows;
  }
  const parsed = rowsSchema.safeParse(readJsonSync(file));
  if (!parsed.success) {
    throw new Error("Invalid auth profile pause state");
  }
  cache = { file, ino: stat.ino, ctime: stat.ctimeMs, rows: parsed.data };
  return parsed.data;
}

function active(row: ProfilePause) {
  return row.until === undefined || row.until > Date.now();
}

export function listProfilePauses(): ProfilePause[] {
  return structuredClone(readRows(pauseFile()).filter(active));
}

export function isProfilePaused(profileId: string): boolean {
  return readRows(pauseFile()).some((row) => row.profileId === profileId && active(row));
}

async function change(profileId: string, replacement?: ProfilePause, expectedId?: string) {
  const file = pauseFile();
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await withFileLock(
    file,
    {
      retries: { retries: 15, factor: 1.5, minTimeout: 10, maxTimeout: 250, randomize: true },
      stale: 30000,
    },
    async () => {
      const rows = readRows(file);
      if (expectedId && !rows.some((row) => row.profileId === profileId && row.id === expectedId)) {
        return;
      }
      const next = rows.filter((row) => row.profileId !== profileId && active(row));
      if (replacement) {
        next.push(replacement);
      }
      await writeJson(file, next, { mode: 0o600, dirMode: 0o700 });
      cache = undefined;
    },
  );
}

export async function pauseProfile(input: Omit<ProfilePause, "id" | "lastCheck" | "failed">) {
  const row = pauseSchema.parse({ ...input, id: randomUUID() });
  if (!active(row)) {
    throw new Error("Pause deadline must be in the future");
  }
  await change(row.profileId, row);
}

export async function resumeProfile(profileId: string) {
  await change(profileId.trim());
}

export async function recordPauseCheck(pause: ProfilePause, result: "fire" | "wait" | "error") {
  await change(
    pause.profileId,
    result === "fire" ? undefined : { ...pause, lastCheck: Date.now(), failed: result === "error" },
    pause.id,
  );
}
