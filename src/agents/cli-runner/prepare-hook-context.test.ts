import { expect, it } from "vitest";
import { unwrapHookFailureClosedError } from "../../plugins/hook-failure-policy.js";
import { createHookRunner } from "../../plugins/hooks.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { prepareCliTurnHookContext, runCliAuthorizedPromptBuild } from "./prepare-hook-context.js";
import type { RunCliAgentParams } from "./types.js";

it("gives CLI prompt-build hooks the device of a user turn only", async () => {
  const build = async (run: Partial<RunCliAgentParams>) => {
    using resources = new DisposableStack();
    const prepared = await prepareCliTurnHookContext(
      { runId: "run-1", approvalReviewerDeviceId: "device-1", ...run } as RunCliAgentParams,
      {
        agentId: "main",
        workspaceDir: "/tmp/workspace",
        modelId: "model",
        contextTokenBudget: 1000,
        skip: true,
        resources,
      },
    );
    return prepared.promptBuildHookContext.requesterDeviceId;
  };
  await expect(build({ trigger: "user" })).resolves.toBe("device-1");
  await expect(build({ trigger: "cron" })).resolves.toBeUndefined();
});

it.each(["fail-closed", "fail-open"] as const)(
  "propagates only a fail-closed authorized CLI prompt guard failure (%s)",
  async (failurePolicy) => {
    const admission = prepareSystemAgentRunAdmission({}, "run-1", "main", "cli-prompt-guard");
    try {
      const admittedRunContext = await admission.admit("embedded");
      const hookRunner = createHookRunner(
        createMockPluginRegistry([
          {
            hookName: "before_prompt_build",
            pluginId: "prompt-guard",
            requiresToolAuthority: true,
            failurePolicy,
            handler: () => {
              throw new Error("guard saw: private request");
            },
          },
        ]),
      );
      const build = runCliAuthorizedPromptBuild({
        hookRunner,
        // SAFETY: the authorized build reads only the admitted context, signal and prompt.
        admitted: { admittedRunContext, prompt: "private request" } as never,
        toolAuthorityFingerprint: "authority-test",
        hookCtx: {},
        messages: async () => [],
        activeToolNames: ["read"],
        history: { replayed: false, gapNotice: false },
      });
      if (failurePolicy === "fail-open") {
        await expect(build).resolves.toBeUndefined();
        return;
      }
      const error = await build.then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      expect(unwrapHookFailureClosedError(error)).toMatchObject({
        hookName: "before_prompt_build",
        pluginId: "prompt-guard",
      });
    } finally {
      admission.close();
    }
  },
);
