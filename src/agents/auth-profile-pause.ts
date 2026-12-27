import { randomUUID } from "node:crypto";
import { z } from "zod";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
export const pauseInputSchema = z.strictObject({
  profileId: z
    .string()
    .trim()
    .min(1)
    .regex(/^[^\p{Cc}]+$/u),

  reason: z
    .string()
    .trim()
    .min(1)
    .regex(/^[^\p{Cc}]+$/u)
    .optional(),
  until: z.number().int().positive().max(8640000000000000).optional(),
  automation: z
    .object({
      jobId: z
        .string()
        .trim()
        .min(1)
        .regex(/^[^\p{Cc}]+$/u),
      after: z.number().int().positive(),
    })
    .optional(),
  trigger: z.string().trim().min(1).optional(),
  quota: z
    .object({ op: z.enum(["<", "<=", ">", ">="]), percent: z.number().min(0).max(100) })
    .optional(),
});
const pauseSchema = pauseInputSchema
  .extend({
    id: z.string().min(1),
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

const key = "authProfiles.pauses";
const owner = resolveGlobalSingleton(
  Symbol.for("openclaw.authProfilePauses"),
  () => ({
    rows: Array<ProfilePause>(),
    tail: Promise.resolve(),
    initialized: false,
  }),
  async (state) => {
    await state.tail;
    state.rows = [];
    state.initialized = false;
  },
);

function serialize(operation: () => Promise<void>) {
  const result = owner.tail.then(operation);
  owner.tail = result.catch(() => undefined);
  return result;
}

// Local callers have no gateway bootstrap. Serialize concurrent first use with writes.
export function ensureProfilePausesLoaded() {
  return owner.initialized ? Promise.resolve() : readPauses(false);
}

export function loadProfilePauses() {
  return readPauses(true);
}

function readPauses(force: boolean) {
  return serialize(async () => {
    if (!force && owner.initialized) {
      return;
    }
    const { readConfigMachineStateAsync } = await import("../state/config-machine-state-async.js");
    const value = await readConfigMachineStateAsync<unknown>(key);
    owner.rows = value === undefined ? [] : z.array(pauseSchema).parse(value).filter(active);
    owner.initialized = true;
  });
}
function active(row: ProfilePause) {
  return row.until === undefined || row.until > Date.now();
}

export function listProfilePauses(): ProfilePause[] {
  return structuredClone(owner.rows.filter(active));
}

export function isProfilePaused(profileId: string): boolean {
  return owner.rows.some((row) => row.profileId === profileId && active(row));
}

function change(
  profileId: string,
  replacement?: ProfilePause,
  expectedId?: string,
  assertCurrent?: () => void,
) {
  return serialize(async () => {
    const { writeProfilePausesAsync } = await import("../state/config-machine-state-async.js");
    const rows = owner.rows;
    if (expectedId && !rows.some((row) => row.profileId === profileId && row.id === expectedId)) {
      return;
    }
    const next = rows.filter((row) => row.profileId !== profileId && active(row));
    if (replacement) {
      next.push(replacement);
    }
    assertCurrent?.();
    await writeProfilePausesAsync(next, assertCurrent ?? (() => {}));
    owner.rows = next;
  });
}
export async function pauseProfile(
  input: Omit<ProfilePause, "id" | "lastCheck" | "failed">,
  assertCurrent?: () => void,
) {
  const row = pauseSchema.parse({ ...input, id: randomUUID() });
  if (!active(row)) {
    throw new Error("Pause deadline must be in the future");
  }
  await change(row.profileId, row, undefined, assertCurrent);
}

export async function resumeProfile(profileId: string, assertCurrent?: () => void) {
  await change(profileId.trim(), undefined, undefined, assertCurrent);
}

export async function recordPauseCheck(pause: ProfilePause, result: "fire" | "wait" | "error") {
  await change(
    pause.profileId,
    result === "fire" ? undefined : { ...pause, lastCheck: Date.now(), failed: result === "error" },
    pause.id,
  );
}
