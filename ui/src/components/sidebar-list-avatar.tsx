import type { JSX } from "@solidjs/web";
import { createSignal, Show, untrack } from "solid-js";
import { createIntersectionObserver } from "../lib/reactive/observers.ts";

// Keep the fixed-size slot, labels and keyboard targets available for every row.
// Only defer the expensive image/sigil subtree beyond the first screen. Once
// loaded, keep it mounted when scrolling away (including reordering keyed rows).
export function renderListAvatar(
  className: string,
  render: () => JSX.Element,
  row?: () => number,
  decorative = false,
) {
  const hidden = decorative ? "true" : undefined;
  if (!row || untrack(row) < 12 || typeof IntersectionObserver === "undefined") {
    return (
      <span class={className} aria-hidden={hidden}>
        {render()}
      </span>
    );
  }
  let slot!: HTMLSpanElement;
  const [ready, setReady] = createSignal(false);
  createIntersectionObserver(
    () => (ready() ? [] : [slot]),
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setReady(true);
      }
    },
    { rootMargin: "200px 0px" },
  );
  return (
    <span ref={slot} class={className} aria-hidden={hidden}>
      <Show when={ready()}>{render()}</Show>
    </span>
  );
}
