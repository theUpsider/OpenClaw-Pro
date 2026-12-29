import { McpCleanupFailures } from "./agent-bundle-mcp-cleanup.js";
import { loadBundleMcpRuntimeModules } from "./agent-bundle-mcp-runtime-modules.js";
import type { BundleMcpSession } from "./agent-bundle-mcp-runtime-shared.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

export type McpSessionDisposals = {
  cleanup: McpCleanupFailures;
  readonly pending: ReadonlySet<Promise<void>>;
  dispose(session: BundleMcpSession): Promise<void>;
};

export function createMcpSessionDisposals(): McpSessionDisposals {
  const pending = new Set<Promise<void>>();
  const failures = new McpCleanupFailures();
  const disposals: McpSessionDisposals = {
    cleanup: failures,
    pending,
    dispose(session) {
      if (session.disposePromise) {
        return session.disposePromise;
      }
      let confirmation: Promise<boolean> | undefined;
      const closing = loadBundleMcpRuntimeModules()
        .then(({ lifecycle }) =>
          lifecycle.disposeMcpClient({
            ...session,
            onLateClose: (result) => {
              confirmation = result;
            },
          }),
        )
        .then((outcome) => {
          if (outcome !== "closed") {
            if (outcome === "uncertain" && confirmation) {
              failures.defer(confirmation);
            } else {
              failures.fail();
            }
            recordAgentCleanupFailure();
          }
        })
        .catch((error: unknown) => {
          failures.fail();
          recordAgentCleanupFailure();
          throw error;
        })
        .finally(() => pending.delete(closing));
      session.disposePromise = closing;
      pending.add(closing);
      return closing;
    },
  };
  return disposals;
}
