import {
  type WorkboardCard,
  type WorkboardDecisionChoices,
  resolveWorkboardDecisionChoices,
} from "./types.ts";

/**
 * The choices a decision card offers, and where they came from. `structured` options
 * were supplied by the agent (`metadata.automation.decisionOptions`) and may carry a
 * description and a recommendation; otherwise the notes' unchecked task items are
 * plain labels; otherwise there is nothing to pick and only the answer field shows.
 */
export type { WorkboardDecisionChoices };

export function resolveWorkboardDecisionOptions(card: WorkboardCard): WorkboardDecisionChoices {
  return resolveWorkboardDecisionChoices(card);
}
