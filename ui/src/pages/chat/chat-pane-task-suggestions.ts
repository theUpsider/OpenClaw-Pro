import type {
  TaskSuggestion,
  TaskSuggestionEvent,
  TaskSuggestionsAcceptResult,
  TaskSuggestionsDismissResult,
  TaskSuggestionsListResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { TASK_SUGGESTIONS_ACCEPT_MODES } from "../../../../packages/gateway-protocol/src/server-capabilities.js";
import { t } from "../../i18n/index.ts";
import { registerChatQuestionPanelEnglish } from "../../i18n/locales/en-chat-question-panel.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { canCallGatewayMethod, isGatewayCapabilityAdvertised } from "../../lib/gateway-methods.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { ChatPaneSharing } from "./chat-pane-sharing.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";

registerChatSessionEnglish();
registerChatQuestionPanelEnglish();

type Action = "accept" | "dismiss";
export type TaskTray = {
  suggestions: readonly TaskSuggestion[];
  busy: ReadonlySet<string>;
  notice: string;
  canAccept: boolean;
  canDismiss: boolean;
  resolve: (item: TaskSuggestion, action: Action) => void;
  close: () => void;
};

export abstract class ChatPaneTaskSuggestions extends ChatPaneSharing {
  readonly tasks: Pick<TaskTray, "suggestions" | "busy" | "notice"> = {
    suggestions: [],
    busy: new Set(),
    notice: "",
  };
  // Each list owns a short-lived exclusion set. A concurrent resolution
  // retires only that ID, not other suggestions arriving in the same list.
  private taskRead?: Set<string>;
  private taskTarget?: string;
  private taskLoadError = "";
  private taskEpoch = 0;

  protected resetTasks() {
    this.taskRead = undefined;
    this.taskLoadError = "";
    this.taskEpoch++;
    this.tasks.suggestions = [];
    this.tasks.busy = new Set();
    this.tasks.notice = "";
  }

  protected override invalidateSessionSharing(payload: unknown): void {
    // Sharing, profile and config changes can revoke prompt access without
    // changing the connection. Clear synchronously before rechecking access.
    this.resetTasks();
    super.invalidateSessionSharing(payload);
    void this.refreshTasks();
  }

  protected syncTaskTarget(sessionId?: string) {
    const target = JSON.stringify([this.state?.sessionKey, sessionId]);
    if (target === this.taskTarget) {
      return;
    }
    const changed = this.taskTarget !== undefined;
    this.taskTarget = target;
    if (changed) {
      this.resetTasks();
      void this.refreshTasks();
    }
  }

  private taskAllowed(action: Action | "list") {
    const state = this.state;
    return Boolean(
      state?.connected &&
      !parseCatalogSessionKey(state.sessionKey) &&
      (action !== "accept" ||
        isGatewayCapabilityAdvertised(
          this.context.gateway.snapshot,
          TASK_SUGGESTIONS_ACCEPT_MODES,
        ) === true) &&
      (action === "list" || !this.isCurrentSessionArchived(state)) &&
      canCallGatewayMethod(
        this.context.gateway.snapshot,
        "taskSuggestions." + action,
        action === "list"
          ? "operator.read"
          : action === "accept"
            ? "operator.admin"
            : "operator.write",
      ),
    );
  }

  protected taskTray(): TaskTray | undefined {
    if (!this.taskAllowed("list")) {
      return undefined;
    }
    const suggestions = this.tasks.suggestions.filter((item) =>
      this.suggestionMatchesCurrentSession(item),
    );
    if (!suggestions.length && !this.tasks.notice) {
      return undefined;
    }
    return {
      suggestions,
      busy: this.tasks.busy,
      notice: this.tasks.notice,
      canAccept: this.taskAllowed("accept"),
      canDismiss: this.taskAllowed("dismiss"),
      resolve: (item, action) => void this.resolveTask(item, action),
      close: () => {
        this.tasks.notice = "";
      },
    };
  }

  protected async refreshTasks(explicit = false) {
    const scope = this.captureConnectionScope();
    if (!scope || !this.taskAllowed("list") || !this.secondarySessionReadsReady(explicit)) {
      return;
    }
    const resolved = new Set<string>();
    this.taskRead = resolved;
    const { sessionKey } = scope.state;
    const agentId = resolveChatAgentId(scope.state);
    const current = () =>
      resolved === this.taskRead &&
      this.isConnectionScopeCurrent(scope) &&
      scope.state.sessionKey === sessionKey &&
      this.taskAllowed("list");
    try {
      const result = await scope.client.request<TaskSuggestionsListResult>("taskSuggestions.list", {
        sessionKey,
        agentId,
      });
      if (current()) {
        if (this.tasks.notice === this.taskLoadError) {
          this.tasks.notice = "";
        }
        this.taskLoadError = "";
        this.tasks.suggestions = result.suggestions.filter(
          (item) => !resolved.has(item.id) && this.suggestionMatchesCurrentSession(item),
        );
      }
    } catch (error) {
      if (current()) {
        this.taskLoadError = t("common.failed") + " " + formatUiError(error);
        this.tasks.notice = this.taskLoadError;
      }
    } finally {
      if (this.taskRead === resolved) {
        this.taskRead = undefined;
      }
    }
  }

  protected handleTaskEvent(event: TaskSuggestionEvent) {
    if (!this.taskAllowed("list")) {
      return;
    }
    if (event.action === "created") {
      if (!event.suggestion || !this.suggestionMatchesCurrentSession(event.suggestion)) {
        return;
      }
      // Broadcasts are invalidations, not authority to display a prompt.
      // Only the access-filtered list can admit a new card.
      void this.refreshTasks(true);
    } else if (event.action === "resolved") {
      this.taskRead?.add(event.taskId);
      if (!this.tasks.suggestions.some((item) => item.id === event.taskId)) {
        return;
      }
      this.removeTask(event.taskId);
      this.tasks.notice = t(
        event.resolution === "accepted"
          ? "chat.sessionSuggestions.state.accepted"
          : event.resolution === "expired"
            ? "chat.questions.expired"
            : "chat.sessionSuggestions.state.dismissed",
      );
    }
  }

  private removeTask(id: string) {
    this.taskRead?.add(id);
    this.tasks.suggestions = this.tasks.suggestions.filter((item) => item.id !== id);
  }

  protected async resolveTask(item: TaskSuggestion, action: Action) {
    const scope = this.captureConnectionScope();
    const taskId = item.id;
    if (
      !scope ||
      !this.taskAllowed("list") ||
      !this.taskAllowed(action) ||
      !this.suggestionMatchesCurrentSession(item) ||
      !this.tasks.suggestions.includes(item) ||
      this.tasks.busy.has(taskId)
    ) {
      return;
    }
    const epoch = this.taskEpoch;
    const sessionKey = scope.state.sessionKey;
    const current = () =>
      epoch === this.taskEpoch &&
      this.isConnectionScopeCurrent(scope) &&
      scope.state.sessionKey === sessionKey;
    this.tasks.busy = new Set(this.tasks.busy).add(taskId);
    this.tasks.notice = "";
    try {
      let notice: string;
      if (action === "accept") {
        const result = await scope.client.request<TaskSuggestionsAcceptResult>(
          "taskSuggestions.accept",
          { taskId, mode: "local" },
        );
        if (result.taskId !== taskId || !result.key?.trim()) {
          throw new Error(t("common.failed"));
        }
        notice = t("chat.sessionSuggestions.state.accepted") + " " + result.key;
      } else {
        const result = await scope.client.request<TaskSuggestionsDismissResult>(
          "taskSuggestions.dismiss",
          { taskId },
        );
        if (result.taskId !== taskId) {
          throw new Error(t("common.failed"));
        }
        notice = t(
          result.dismissed
            ? "chat.sessionSuggestions.state.dismissed"
            : "chat.questions.unavailable",
        );
      }
      if (current()) {
        this.removeTask(taskId);
        this.tasks.notice = notice;
      }
    } catch (error) {
      if (current()) {
        this.tasks.notice = formatUiError(error);
        void this.refreshTasks(true);
      }
    } finally {
      if (current()) {
        const busy = new Set(this.tasks.busy);
        busy.delete(taskId);
        this.tasks.busy = busy;
      }
    }
  }
}
