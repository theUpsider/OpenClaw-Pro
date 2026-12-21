// Reasoning effort utility tests cover provider reasoning effort normalization.
import { describe, expect, it } from "vitest";
import { ALL_THINKING_LEVELS } from "../../../auto-reply/thinking.shared.js";
import { mapThinkingLevelToReasoningEffort } from "./reasoning-effort-utils.js";

describe("mapThinkingLevelToReasoningEffort", () => {
  it('maps "off" to "none"', () => {
    expect(mapThinkingLevelToReasoningEffort("off")).toBe("none");
  });

  it('maps "adaptive" to "medium"', () => {
    expect(mapThinkingLevelToReasoningEffort("adaptive")).toBe("medium");
  });

  it('maps "max" to "xhigh"', () => {
    expect(mapThinkingLevelToReasoningEffort("max")).toBe("xhigh");
  });

  it('defensively maps logical "ultra" to the strongest generic wire effort', () => {
    expect(mapThinkingLevelToReasoningEffort("ultra")).toBe("xhigh");
  });

  it.each(["minimal"] as const)("passes through %s unchanged", (level) => {
    expect(mapThinkingLevelToReasoningEffort(level)).toBe(level);
  });

  it("rejects persistent mode as a fixed reasoning effort", () => {
    expect(() => mapThinkingLevelToReasoningEffort("persistent")).toThrow(
      "Persistent is a turn mode, not a fixed reasoning effort.",
    );
  });

  it("maps logical Hyper like Ultra and preserves other reasoning levels", () => {
    expect(
      Object.fromEntries(
        ALL_THINKING_LEVELS.filter((level) => level !== "persistent").map((level) => [
          level,
          mapThinkingLevelToReasoningEffort(level),
        ]),
      ),
    ).toEqual({
      off: "none",
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      adaptive: "medium",
      max: "xhigh",
      ultra: "xhigh",
      hyper: "xhigh",
    });
  });
});
