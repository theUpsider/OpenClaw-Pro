import { expect, it } from "vitest";
import { buildCronRunAdmissionError } from "./run-admission-error.js";

it("names the mismatched agents and the fix for a cross-agent owner/store refusal", () => {
  const message = buildCronRunAdmissionError(
    "SQLite session store path belongs to agent claire; requested agent main.",
  );
  expect(message).toContain("This automation's access could not be admitted");
  expect(message).toContain("runs as agent claire");
  expect(message).toContain("recorded owner session belongs to agent main");
  expect(message).toContain("Recreate the automation from agent claire's conversation");
  expect(message).not.toContain("from a chat that still has access");
});

it("keeps the generic next step for an unrelated admission cause", () => {
  const message = buildCronRunAdmissionError("its conversation is archived");
  expect(message).toContain("its conversation is archived");
  expect(message).toContain("Recreate the automation from a chat that still has access.");
});

it("keeps the generic next step when the store and request agree", () => {
  const message = buildCronRunAdmissionError(
    "SQLite session store path belongs to agent main; requested agent main.",
  );
  expect(message).toContain("Recreate the automation from a chat that still has access.");
});
