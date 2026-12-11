import { expect, it } from "vitest";
import type { CronJobCreate, CronJobPatch, CronStoredJob, CronStoreFile } from "../types.js";
import { planCronJobMutation } from "./job-mutations.js";

const NOW = 1_700_000_000_000;
const EMPTY: CronStoreFile = { version: 1, jobs: [] };

function jobInput(overrides: Partial<CronJobCreate> = {}): CronJobCreate {
  return {
    id: "job-1",
    name: "Cross-agent probe",
    enabled: true,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Handle it" },
    ...overrides,
  };
}

const snapshot = (nowMs: number) => ({
  nowMs,
  defaultAgentId: "main",
  cronConfig: {},
  configuredChannels: [] as string[],
});

/** A plugin's cron API and the Template gateway both reach this plan; the Gateway does not. */
function add(input: CronJobCreate, options = {}) {
  return planCronJobMutation(
    EMPTY,
    { kind: "add", input, options: { captured: false, ...options } },
    snapshot(NOW),
  );
}

function seededStore(): CronStoreFile {
  const plan = add(
    jobInput({
      agentId: "claire",
      owner: { agentId: "claire", sessionKey: "agent:claire:main" },
    }),
  );
  const stored = plan.job;
  if (!stored) {
    throw new Error("the seeded plan produced no job");
  }
  return { version: 1, jobs: [stored] };
}

function update(store: CronStoreFile, patch: CronJobPatch) {
  return planCronJobMutation(
    store,
    { kind: "update", id: store.jobs[0]?.id ?? "job-1", patch, options: { captured: false } },
    snapshot(NOW + 1),
  );
}

// The stored shape the reported job had: a requester conversation of another agent than the
// automation runs as. Admission refuses its first run inside the job's own session store.
function withForeignOwner(store: CronStoreFile): CronStoreFile {
  const [first, ...rest] = store.jobs;
  if (!first) {
    throw new Error("the seeded store has no job");
  }
  const mismatched: CronStoredJob = {
    ...first,
    owner: { agentId: "ops", sessionKey: "agent:ops:main" },
  };
  return { version: 1, jobs: [mismatched, ...rest] };
}

it("refuses an add that records another agent's requester conversation", () => {
  expect(() =>
    add(jobInput({ agentId: "claire", owner: { agentId: "ops", sessionKey: "agent:ops:main" } })),
  ).toThrow(/owned by agent ops's conversation but runs as agent claire/);
});

it("accepts an add whose requester conversation belongs to the agent it runs as", () => {
  const plan = add(
    jobInput({ agentId: "claire", owner: { agentId: "claire", sessionKey: "agent:claire:main" } }),
  );
  expect(plan.job?.owner).toEqual({ agentId: "claire", sessionKey: "agent:claire:main" });
});

it("accepts an operator add that records no requester conversation", () => {
  const plan = add(jobInput({ agentId: "claire" }));
  expect(plan.job?.owner).toBeUndefined();
});

it("keeps the existing account-policy binding pinned to the persisted owner", () => {
  // Pre-existing invariant (stampScheduledToolPolicy): a captured account policy is stamped only
  // when it matches the persisted owner, so a foreign account-policy session cannot be attached to
  // a new automation at all.
  expect(() =>
    add(jobInput({ agentId: "claire", owner: { agentId: "ops", sessionKey: "agent:ops:main" } }), {
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: "agent:ops:main",
        ownerAccountId: "default",
      },
    }),
  ).toThrow(/scheduled account policy must match the persisted job owner/);
});

it("refuses an automation whose owner, policy and execution agent disagree", () => {
  expect(() =>
    add(
      jobInput({
        agentId: "claire",
        owner: { agentId: "ops", sessionKey: "agent:ops:main", accountId: "default" },
        payload: { kind: "agentTurn", message: "Handle it", toolsAllow: ["*"] },
      }),
      {
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: "agent:ops:main",
          ownerAccountId: "default",
        },
      },
    ),
  ).toThrow(/owned by agent ops's conversation but runs as agent claire/);
});

it("refuses an update that retargets an automation while it keeps a foreign requester", () => {
  expect(() => update(withForeignOwner(seededStore()), { agentId: "claire2" })).toThrow(
    /owned by agent ops's conversation but runs as agent claire2/,
  );
});

it("still allows disabling an automation that already mismatches", () => {
  const plan = update(withForeignOwner(seededStore()), { enabled: false });
  expect(plan.job?.enabled).toBe(false);
});

it("refuses a payload edit while the requester conversation still mismatches", () => {
  // `owner` is add-only, so a mismatched automation cannot be repaired in place: the operator
  // removes and recreates it, and no edit may quietly keep it around unstartable.
  expect(() =>
    update(withForeignOwner(seededStore()), {
      payload: { kind: "agentTurn", message: "Edited" },
    }),
  ).toThrow(/owned by agent ops's conversation but runs as agent claire/);
});

it("accepts an update that leaves the requester scope alone", () => {
  const plan = update(seededStore(), { displayName: "Renamed" });
  expect(plan.job?.displayName).toBe("Renamed");
});
