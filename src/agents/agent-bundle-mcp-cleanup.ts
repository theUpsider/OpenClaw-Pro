import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import type { SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import { recordModelFallbackStop } from "./model-fallback-stop.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

class UnconfirmedMcpCleanup extends Error {
  constructor() {
    super("MCP runtime cleanup could not confirm closure");
    recordModelFallbackStop(this);
  }
}

class PendingMcpCleanup extends UnconfirmedMcpCleanup {
  readonly owner: WeakRef<SessionMcpRuntime>;

  constructor(
    runtime: SessionMcpRuntime,
    readonly confirmations: ReadonlySet<Promise<boolean>>,
  ) {
    super();
    this.owner = new WeakRef(runtime);
  }
}

export class McpCleanupFailures {
  private permanent?: { reason: unknown };
  private readonly waiting = new Set<Promise<boolean>>();

  constructor(private readonly recovered?: () => void) {}

  get failed(): boolean {
    return Boolean(this.permanent) || this.waiting.size > 0;
  }

  assertClosed(runtime: SessionMcpRuntime): void {
    if (this.failed) {
      recordAgentCleanupFailure();
      throw this.permanent
        ? this.permanent.reason
        : new PendingMcpCleanup(runtime, new Set(this.waiting));
    }
  }

  fail(reason: unknown = new UnconfirmedMcpCleanup()): void {
    this.permanent ??= {
      reason: reason instanceof PendingMcpCleanup ? new UnconfirmedMcpCleanup() : reason,
    };
    this.waiting.clear();
  }

  defer(confirmation: Promise<boolean>): void {
    if (this.permanent || this.waiting.has(confirmation)) {
      return;
    }
    this.waiting.add(confirmation);
    const settle = (confirmed: boolean) => {
      if (!this.waiting.delete(confirmation)) {
        return;
      }
      if (confirmed !== true) {
        this.fail();
      } else if (!this.failed) {
        this.recovered?.();
      }
    };
    runInDetachedAsyncContext(() => {
      void confirmation.then(settle, () => settle(false));
    });
  }

  async join(
    runtime: SessionMcpRuntime,
    source: Pick<SessionMcpRuntime, "joinCleanup"> = runtime,
  ): Promise<void> {
    try {
      if (!source.joinCleanup) {
        throw new Error("MCP runtime does not expose cleanup ownership");
      }
      await source.joinCleanup();
    } catch (error) {
      if (
        error instanceof PendingMcpCleanup &&
        error.owner.deref() === runtime &&
        error.confirmations.size
      ) {
        for (const confirmation of error.confirmations) {
          this.defer(confirmation);
        }
      } else {
        this.fail(error);
      }
      throw error;
    }
  }

  async disposeAndJoin(runtime: SessionMcpRuntime): Promise<void> {
    try {
      await runtime.dispose();
    } catch (error) {
      this.fail(error);
      throw error;
    }
    await this.join(runtime);
  }
}
