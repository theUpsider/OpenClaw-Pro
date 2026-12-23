import { expect, it } from "vitest";
import type { TaskSuggestion } from "../../../packages/gateway-protocol/src/schema/task-suggestions.js";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import {
  createChatFlowE2eSuite,
  installMockGateway,
  newChatPage,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it.each(["accept", "dismiss", "read"])(
    "handles a live suggestion in webchat: %s",
    async (action) => {
      const german = action === "dismiss";
      const page = await newChatPage(
        suite,
        german
          ? { locale: "de-DE", serviceWorkers: "block", viewport: { width: 400, height: 820 } }
          : undefined,
      );
      const suggestion: TaskSuggestion = {
        id: "task_123",
        title: "Remove stale adapter",
        prompt: "Remove the unused adapter in src/example.ts and update tests.",
        tldr: "The adapter is unreachable and adds maintenance cost.",
        cwd: "/projects/example",
        sessionKey: "agent:main:main",
        agentId: "main",
        createdAt: Date.now(),
      };
      const taskId = suggestion.id;
      const gateway = await installMockGateway(page, {
        operatorScopes: [action === "read" ? "operator.read" : "operator.admin"],
        featureCapabilities: [GATEWAY_SERVER_CAPS.TASK_SUGGESTIONS_ACCEPT_MODES],
        featureEvents: ["task.suggestion"],
        featureMethods: [
          "chat.metadata",
          "chat.startup",
          "taskSuggestions.list",
          "taskSuggestions.accept",
          "taskSuggestions.dismiss",
        ],
        methodResponses: {
          "taskSuggestions.list": { suggestions: [] },
          "taskSuggestions.accept": { taskId, key: "agent:main:dashboard:suggested" },
          "taskSuggestions.dismiss": { taskId, dismissed: true },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      const draft = "Continue the current conversation.";
      if (action !== "read") {
        await composer.fill(draft, { timeout: 10_000 });
      }
      const sourceUrl = page.url();
      await gateway.waitForRequest("taskSuggestions.list");
      await gateway.setMethodResponse("taskSuggestions.list", { suggestions: [suggestion] });
      await gateway.emitGatewayEvent("task.suggestion", { action: "created", suggestion });
      const card = page.locator(".task-suggestion-card").filter({ hasText: suggestion.title });
      await card.waitFor({ state: "visible", timeout: 10_000 });
      await gateway.setMethodResponse("taskSuggestions.list", { suggestions: [] });
      const button = (name: string) => card.getByRole("button", { name, exact: true });
      expect(
        await button(german ? "Sitzung starten · Lokal" : "Start session · Local").isVisible(),
      ).toBe(false);
      if (action === "read") {
        await button("Review").click();
        await card.getByText(suggestion.prompt, { exact: true }).waitFor();
        expect(await button("Start session · Local").count()).toBe(0);
        expect(await button("Dismiss").count()).toBe(0);
        await gateway.emitGatewayEvent("task.suggestion", {
          action: "resolved",
          taskId,
          resolution: "expired",
        });
        await card.waitFor({ state: "detached" });
        expect(await gateway.getRequests("taskSuggestions.accept")).toHaveLength(0);
        return;
      }
      if (action === "accept") {
        await button("Review").click();
        await card.getByText(suggestion.prompt, { exact: true }).waitFor();
        expect(await gateway.getRequests("taskSuggestions.accept")).toHaveLength(0);
        await button("Start session · Local").click();
      } else {
        await button("Überprüfen").click();
        await card.getByText(suggestion.cwd, { exact: true }).waitFor();
        expect(await button("Sitzung starten · Lokal").isVisible()).toBe(true);
        await button("Verwerfen").click();
      }
      await gateway.waitForRequest(`taskSuggestions.${action}`);
      await card.waitFor({ state: "detached", timeout: 10_000 });
      const params = async (method: string) =>
        (await gateway.getRequests(method)).map((request) => request.params);
      expect(await params("taskSuggestions.accept")).toEqual(
        action === "accept" ? [{ taskId, mode: "local" }] : [],
      );
      expect(await params("taskSuggestions.dismiss")).toEqual(
        action === "dismiss" ? [{ taskId }] : [],
      );
      expect(await params("chat.send")).toEqual([]);
      expect(page.url()).toBe(sourceUrl);
      expect(await composer.inputValue()).toBe(draft);
    },
  );
});
