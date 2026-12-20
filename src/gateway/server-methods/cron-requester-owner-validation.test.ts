import { expect, it } from "vitest";
import { assertCronRequesterOwnerMatchesAgent } from "./cron-input-validation.js";

it("rejects a requester owner conversation that belongs to another agent", () => {
  expect(() =>
    assertCronRequesterOwnerMatchesAgent({
      agentId: "worker",
      owner: { agentId: "main", sessionKey: "agent:main:dashboard:creator" },
    }),
  ).toThrow(/owned by agent main's conversation but runs as agent worker/);
});

it("rejects an account tool policy pinned to another agent's session", () => {
  expect(() =>
    assertCronRequesterOwnerMatchesAgent({
      agentId: "worker",
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: "agent:main:main",
        ownerAccountId: "default",
      },
    }),
  ).toThrow(/owned by agent main/);
});

it("accepts an owner conversation on the agent the automation runs as", () => {
  expect(() =>
    assertCronRequesterOwnerMatchesAgent({
      agentId: "worker",
      owner: { agentId: "worker", sessionKey: "agent:worker:main" },
    }),
  ).not.toThrow();
});

it("accepts an operator automation that records no requester session", () => {
  expect(() => assertCronRequesterOwnerMatchesAgent({ agentId: "worker" })).not.toThrow();
});

it("accepts a job that inherits the configured default agent", () => {
  expect(() =>
    assertCronRequesterOwnerMatchesAgent({
      owner: { agentId: "ops", sessionKey: "agent:ops:main" },
    }),
  ).not.toThrow();
});
