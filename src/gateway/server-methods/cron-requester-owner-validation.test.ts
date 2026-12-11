import { expect, it } from "vitest";
import { assertCronRequesterOwnerMatchesAgent } from "./cron-input-validation.js";

const job = (overrides: Record<string, unknown> = {}) => ({
  name: "x",
  schedule: { kind: "every", everyMs: 3_600_000 },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "m" },
  ...overrides,
});

it("rejects a requester owner conversation that belongs to another agent", () => {
  expect(() =>
    assertCronRequesterOwnerMatchesAgent(
      job({
        agentId: "worker",
        owner: { agentId: "main", sessionKey: "agent:main:dashboard:creator" },
      }),
    ),
  ).toThrow(/owned by agent main's conversation but runs as agent worker/);
});

it("rejects an account tool policy pinned to another agent's session", () => {
  expect(() =>
    assertCronRequesterOwnerMatchesAgent(
      job({
        agentId: "worker",
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: "agent:main:main",
          ownerAccountId: "default",
        },
      }),
    ),
  ).toThrow(/owned by agent main/);
});

it("accepts an owner conversation on the agent the automation runs as", () => {
  expect(() =>
    assertCronRequesterOwnerMatchesAgent(
      job({ agentId: "worker", owner: { agentId: "worker", sessionKey: "agent:worker:main" } }),
    ),
  ).not.toThrow();
});

it("accepts an operator automation that records no requester session", () => {
  expect(() => assertCronRequesterOwnerMatchesAgent(job({ agentId: "worker" }))).not.toThrow();
});

it("accepts a job that inherits the configured default agent", () => {
  expect(() =>
    assertCronRequesterOwnerMatchesAgent(
      job({ owner: { agentId: "ops", sessionKey: "agent:ops:main" } }),
    ),
  ).not.toThrow();
});
