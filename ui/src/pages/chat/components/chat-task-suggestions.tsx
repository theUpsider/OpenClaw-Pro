import { createSignal, For, Show } from "solid-js";
import { t } from "../../../i18n/index.ts";
import type { TaskTray } from "../chat-pane-task-suggestions.ts";

export function ChatTasks(props: { tray: TaskTray }) {
  return (
    <section class="task-suggestion-tray" aria-label={t("chat.taskSuggestions.title")}>
      <Show when={props.tray.notice}>
        <div role="status">
          {props.tray.notice}{" "}
          <button type="button" class="btn btn--sm" onClick={() => props.tray.close()}>
            {t("chat.taskSuggestions.close")}
          </button>
        </div>
      </Show>
      <For each={props.tray.suggestions}>
        {(item) => {
          const [review, setReview] = createSignal(false);
          const busy = () => props.tray.busy.has(item.id);
          return (
            <article class="task-suggestion-card">
              <strong>{item.title}</strong>
              <div>{item.tldr}</div>
              <Show when={review()}>
                <div>
                  {t("chat.taskSuggestions.target")} <bdi>{item.cwd}</bdi> ·{" "}
                  <bdi>{item.agentId}</bdi>
                </div>
                <strong>{t("chat.taskSuggestions.prompt")}</strong>
                <div class="task-suggestion-prompt">{item.prompt}</div>
              </Show>
              <div class="task-suggestion-actions">
                <button
                  type="button"
                  class="btn btn--sm"
                  onClick={() => setReview((value) => !value)}
                >
                  {t(review() ? "chat.taskSuggestions.hide" : "chat.taskSuggestions.review")}
                </button>
                <Show when={review() && props.tray.canAccept}>
                  <button
                    type="button"
                    class="btn btn--sm primary"
                    disabled={busy()}
                    onClick={() => props.tray.resolve(item, "accept")}
                  >
                    {t("chat.taskSuggestions.start")}
                  </button>
                </Show>
                <Show when={props.tray.canDismiss}>
                  <button
                    type="button"
                    class="btn btn--sm"
                    disabled={busy()}
                    onClick={() => props.tray.resolve(item, "dismiss")}
                  >
                    {t("chat.taskSuggestions.dismiss")}
                  </button>
                </Show>
                <Show when={busy()}>
                  <span role="status">{t("chat.taskSuggestions.pending")}</span>
                </Show>
              </div>
            </article>
          );
        }}
      </For>
    </section>
  );
}
