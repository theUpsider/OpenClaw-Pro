import { describe, expect, it } from "vitest";
import {
  assertCronRequesterOwnerMatchesAgent,
  cronRequesterOwnerScopeMismatch,
} from "./requester-owner-scope.js";

type Scope = Parameters<typeof cronRequesterOwnerScopeMismatch>[0];

const scope = (input: Record<string, unknown>): Scope => input as unknown as Scope;

describe("cronRequesterOwnerScopeMismatch", () => {
  it("names both agents when a requester conversation belongs to another agent", () => {
    expect(
      cronRequesterOwnerScopeMismatch(
        scope({
          agentId: "claire",
          owner: { agentId: "ops", sessionKey: "agent:ops:main" },
        }),
      ),
    ).toEqual({ requesterAgentId: "ops", effectiveAgentId: "claire" });
  });

  it("resolves the execution agent from the job's own session key", () => {
    expect(
      cronRequesterOwnerScopeMismatch(
        scope({ sessionKey: "agent:claire:main", owner: { sessionKey: "agent:ops:main" } }),
      ),
    ).toEqual({ requesterAgentId: "ops", effectiveAgentId: "claire" });
  });

  it("normalizes the compared agent ids", () => {
    expect(
      cronRequesterOwnerScopeMismatch(
        scope({ agentId: " Claire ", owner: { sessionKey: "agent:OPS:main" } }),
      ),
    ).toEqual({ requesterAgentId: "ops", effectiveAgentId: "claire" });
  });

  it("treats an account tool policy pinned to another agent's session as a requester", () => {
    expect(
      cronRequesterOwnerScopeMismatch(
        scope({
          agentId: "claire",
          scheduledToolPolicy: {
            version: 1,
            mode: "account",
            ownerSessionKey: "agent:ops:main",
            ownerAccountId: "default",
          },
        }),
      ),
    ).toEqual({ requesterAgentId: "ops", effectiveAgentId: "claire" });
  });

  it.each([
    [
      "a matching requester conversation",
      { agentId: "claire", owner: { sessionKey: "agent:claire:main" } },
    ],
    ["an operator automation with no requester session", { agentId: "claire" }],
    [
      "a job that inherits the configured default agent",
      { owner: { sessionKey: "agent:ops:main" } },
    ],
    [
      "a requester session that names no agent",
      { agentId: "claire", owner: { sessionKey: "global" } },
    ],
    ["a requester agent without a session key", { agentId: "claire", owner: { agentId: "ops" } }],
  ])("returns undefined for %s", (_case, input) => {
    expect(cronRequesterOwnerScopeMismatch(scope(input))).toBeUndefined();
  });
});

describe("assertCronRequesterOwnerMatchesAgent", () => {
  it("refuses a foreign requester conversation and names the repair", () => {
    expect(() =>
      assertCronRequesterOwnerMatchesAgent(
        scope({ agentId: "claire", owner: { sessionKey: "agent:ops:main" } }),
      ),
    ).toThrow(
      /owned by agent ops's conversation but runs as agent claire; a session store is per agent/,
    );
  });

  it("accepts a requester conversation on the agent the automation runs as", () => {
    expect(() =>
      assertCronRequesterOwnerMatchesAgent(
        scope({ agentId: "claire", owner: { sessionKey: "agent:claire:main" } }),
      ),
    ).not.toThrow();
  });
});
