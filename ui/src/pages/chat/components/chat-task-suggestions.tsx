import { createSignal, For, Show } from "solid-js";
import { registerNewSessionSetupEnglish } from "../../../i18n/locales/en-new-session-setup.ts";
import { registerSessionMachineDetailsEnglish } from "../../../i18n/locales/en-session-machine-details.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { TaskTray } from "../chat-pane-task-suggestions.ts";

registerEnglishCatalog(registerNewSessionSetupEnglish);
registerEnglishCatalog(registerSessionMachineDetailsEnglish);

export function ChatTasks(props: { tray: TaskTray }) {
  return (
    <section
      class="task-suggestion-tray"
      style={{
        "max-height": "min(35dvh, 22rem)",
        overflow: "auto",
        "overflow-wrap": "anywhere",
        "font-size": "0.875rem",
        color: "var(--text)",
      }}
      aria-label={t("newSession.title")}
    >
      <Show when={props.tray.notice}>
        <div role="status">
          {props.tray.notice}{" "}
          <button type="button" class="btn btn--sm" onClick={() => props.tray.close()}>
            {t("common.close")}
          </button>
        </div>
      </Show>
      <For each={props.tray.suggestions}>
        {(item) => {
          const [review, setReview] = createSignal(false);
          const busy = () => props.tray.busy.has(item.id);
          return (
            <article
              class="task-suggestion-card"
              style={{
                padding: "8px 12px",
                border: "1px solid var(--border)",
                "border-radius": "12px",
                background: "var(--card)",
              }}
            >
              <strong>{item.title}</strong>
              <div>{item.tldr}</div>
              <Show when={review()}>
                <div>
                  {t("newSession.folder")}: <bdi>{item.cwd}</bdi>
                  <Show when={item.agentId}>
                    {" "}
                    · <bdi>{item.agentId}</bdi>
                  </Show>
                </div>
                <strong>{t("chat.messages.unattributedSender")}</strong>
                <div
                  class="task-suggestion-prompt"
                  style={{ "white-space": "pre-wrap", "user-select": "text" }}
                >
                  {item.prompt}
                </div>
              </Show>
              <div
                class="task-suggestion-actions"
                style={{
                  display: "flex",
                  "flex-wrap": "wrap",
                  "align-items": "center",
                  gap: "6px",
                  "margin-top": "6px",
                }}
              >
                <button
                  type="button"
                  class="btn btn--sm"
                  onClick={() => setReview((value) => !value)}
                >
                  {t(review() ? "common.close" : "chat.sidePanel.review")}
                </button>
                <Show when={review() && props.tray.canAccept}>
                  <button
                    type="button"
                    class="btn btn--sm primary"
                    disabled={busy()}
                    onClick={() => props.tray.resolve(item, "accept")}
                  >
                    {t("newSession.start")} · {t("sessionsView.machineLocal")}
                  </button>
                </Show>
                <Show when={props.tray.canDismiss}>
                  <button
                    type="button"
                    class="btn btn--sm"
                    disabled={busy()}
                    onClick={() => props.tray.resolve(item, "dismiss")}
                  >
                    {t("chat.pendingInputs.dismiss")}
                  </button>
                </Show>
                <Show when={busy()}>
                  <span role="status">{t("common.working")}</span>
                </Show>
              </div>
            </article>
          );
        }}
      </For>
    </section>
  );
}
