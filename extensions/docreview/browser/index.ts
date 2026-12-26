import { defineControlUiPlugin, type ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { mountReviewEditor, renderReviewBody, REVIEW_STYLES } from "../browser-api.js";
import { createReviewClient } from "./client.js";
import { layoutStyles } from "./layout-styles.js";
import { mountReviewLayout } from "./layout.js";
import { createLiveSpeech } from "./live-speech.js";

const id = "docreview";
const label = "OpenReview";
const target = (documentId: string) => ({ id, params: { documentId } });

const mount: ControlUiView = (container, context) => {
  const { host } = context;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, lifetime.signal]);
  if (signal.aborted) {
    return undefined;
  }
  const wrapper = container.ownerDocument.createElement("div");
  const root = wrapper.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${REVIEW_STYLES}${layoutStyles}</style><div class="openreview">${renderReviewBody()}</div>`;
  container.append(wrapper);
  mountReviewLayout(root, host, signal);
  const editor = mountReviewEditor(root, {
    client: createReviewClient(host, signal),
    signal,
    href: (documentId) => host.navigation.pageHref(target(documentId)),
    navigate: (documentId) => host.navigation.openPage(target(documentId)),
    canWrite: host.connection.canWrite,
    locale: host.locale,
    speech: (callbacks) => createLiveSpeech(host, container.ownerDocument, callbacks),
  });
  const syncAccess = () => {
    if (!signal.aborted) {
      editor.setWritable(host.connection.canWrite);
    }
  };
  const unsubscribe = host.subscribe(syncAccess);
  editor.select(context.props.documentId);
  return {
    update(next) {
      if (signal.aborted || next.signal.aborted) {
        return;
      }
      syncAccess();
      editor.select(next.props.documentId);
    },
    dispose() {
      lifetime.abort();
      unsubscribe();
      editor.dispose();
      wrapper.remove();
    },
  };
};

const ATTENTION_POLL_MS = 60_000;

function revisedNotice(locale: string, title: string): string {
  return locale.toLowerCase().startsWith("de")
    ? `OpenReview: „${title}“ ist überarbeitet und wartet auf dich.`
    : `OpenReview: "${title}" was revised and waits for you.`;
}

export default defineControlUiPlugin({
  id,
  activate(host) {
    const page = host.ui.registerPage({ id, label, mount });
    // The navigation item carries the number of documents that wait for the reviewer.
    let shown = label;
    let navigation = host.ui.registerNavigation({ id, label, page: { id }, icon: "fileText" });
    const announced = new Set<string>();
    let first = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (host.signal?.aborted) {
        return;
      }
      try {
        const attention = await host.request<{
          waiting: number;
          revised: { id: string; title: string }[];
        }>("docreview.documents.attention", {});
        const next = attention.waiting > 0 ? `${label} (${attention.waiting})` : label;
        if (next !== shown && !host.signal?.aborted) {
          navigation();
          navigation = host.ui.registerNavigation({
            id,
            label: next,
            page: { id },
            icon: "fileText",
          });
          shown = next;
        }
        // One quiet notice per new revision in this window; none for what was there on load.
        for (const entry of attention.revised) {
          if (!announced.has(entry.id)) {
            announced.add(entry.id);
            if (!first) {
              host.ui.showToast({
                message: revisedNotice(host.locale, entry.title),
                severity: "info",
                placement: "background",
              });
            }
          }
        }
        first = false;
      } catch {
        // An older Gateway without the method keeps the plain label.
      }
      if (!host.signal?.aborted) {
        timer = setTimeout(() => void poll(), ATTENTION_POLL_MS);
      }
    };
    void poll();
    return () => {
      if (timer) {
        clearTimeout(timer);
      }
      navigation();
      page();
    };
  },
});
