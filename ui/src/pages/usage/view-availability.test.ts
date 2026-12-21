import { createSignal } from "solid-js";
import { expect, it } from "vitest";
import { createEmptyCostUsageTotals } from "../../../../src/infra/session-cost-usage-totals.js";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { createUsageProps, projectUsageData, usageSession } from "./view.test-support.ts";
import { renderUsage } from "./view.tsx";

it("counts interrupted messages without adding tokens or cost to the measured totals", () => {
  const base = createUsageProps();
  const interrupted = usageSession(
    "interrupted",
    "interrupted",
    "ollama",
    createEmptyCostUsageTotals(),
  );
  interrupted.usage!.messageCounts!.errors = 1;
  const completeTotals = {
    ...createEmptyCostUsageTotals(),
    input: 1312,
    cacheRead: 1312,
    totalTokens: 2624,
  };
  const completed = usageSession("completed", "completed", "ollama", completeTotals);
  const sessions = [interrupted, completed];
  const container = document.createElement("div");
  const [selection, setSelection] = createSignal<string[]>([]);
  const props = createUsageProps();
  mountSolid(
    () =>
      renderUsage({
        ...props,
        get data() {
          return { ...base.data, ...projectUsageData(sessions, { selectedSessions: selection() }) };
        },
        get filters() {
          return { ...base.filters, selectedSessions: selection() };
        },
      }),
    { container },
  );
  flush();

  expect(
    [...container.querySelectorAll(".usage-metric-badge strong")].map((node) => node.textContent),
  ).toEqual(["2.6K", "$0.00", "2"]);
  expect(container.querySelector(".usage-trend-section")).not.toBeNull();
  expect(container.querySelector('.usage-callout[role="note"]')).toBeNull();
  expect(
    container.querySelector('[title="interrupted session"] .session-bar-value')?.textContent,
  ).toBe("0");
  expect(
    container.querySelector('[title="completed session"] .session-bar-value')?.textContent,
  ).toBe("2.6K");
  expect(container.querySelector(".sessions-card-count")?.textContent).toContain("2 shown");
  expect(container.querySelector(".cost-breakdown-total")?.textContent?.trim()).toBe("Total: 2.6K");
  const summaryValue = (title: string) =>
    Array.from(container.querySelectorAll(".usage-summary-card"))
      .find((card) =>
        card.querySelector(".usage-summary-title")?.textContent?.trim().startsWith(title),
      )
      ?.querySelector(".usage-summary-value")
      ?.textContent?.trim();
  expect(summaryValue("Cache hit rate")).toBe("50.0%");
  expect(summaryValue("Avg tokens / msg")).toBe("656");
  expect(summaryValue("Messages")).toBe("4");
  expect(summaryValue("Error rate")).toBe("25.00%");
  expect(container.textContent).not.toContain("of cost");

  setSelection(["completed"]);
  flush();
  expect(
    [...container.querySelectorAll(".usage-metric-badge strong")].map((node) => node.textContent),
  ).toEqual(["2.6K", "$0.00", "1"]);
  expect(container.querySelector(".usage-trend-section")).not.toBeNull();
  expect(container.querySelector('.usage-callout[role="note"]')).toBeNull();
  expect(container.querySelector(".cost-breakdown-total")?.textContent?.trim()).toBe("Total: 2.6K");
  expect(summaryValue("Avg tokens / msg")).toBe("1.3K");
  expect(summaryValue("Messages")).toBe("2");
  expect(summaryValue("Error rate")).toBe("0.00%");
});

it("retains both days in the calendar when only the measured day is selected", () => {
  const session = usageSession("mixed-days", "main", "ollama", {
    ...createEmptyCostUsageTotals(),
    input: 100,
    totalTokens: 100,
  });
  session.usage!.activityDates = ["2026-05-14", "2026-05-15"];
  session.usage!.dailyBreakdown = [
    { ...createEmptyCostUsageTotals(), date: "2026-05-14", tokens: 100, cost: 0, totalTokens: 100 },
    {
      ...createEmptyCostUsageTotals(),
      date: "2026-05-15",
      tokens: 0,
      cost: 0,
    },
  ];
  const base = createUsageProps();
  const selectedDays = ["2026-05-14"];
  const props = createUsageProps({
    data: { ...base.data, ...projectUsageData([session], { selectedDays }) },
    filters: { ...base.filters, startDate: "2026-03-01", endDate: "2026-05-15", selectedDays },
  });
  const container = document.createElement("div");
  mountSolid(() => renderUsage(props), { container });
  flush();
  // The selected day is complete, so its total is exact.
  expect(container.querySelector(".usage-metric-badge strong")?.textContent).toBe("100");
  expect(container.querySelector(".usage-trend-section")).not.toBeNull();
  const days = Array.from(container.querySelectorAll(".usage-heatmap__cell"));
  expect(days.at(-2)?.getAttribute("aria-label")).toContain("May 14, 2026 · 100 tokens");
  expect(days.at(-1)?.getAttribute("aria-label")).toContain("May 15, 2026 · 0 tokens");
  expect(container.querySelector('.usage-callout[role="note"]')).toBeNull();
});
