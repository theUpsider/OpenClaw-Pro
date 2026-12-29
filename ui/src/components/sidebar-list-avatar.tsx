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
  options?: { decorative: boolean; revealed: () => boolean },
) {
  const hidden = options?.decorative ? "true" : undefined;
  if (!row || untrack(row) < 12 || typeof IntersectionObserver === "undefined") {
    return (
      <span class={className} aria-hidden={hidden}>
        {render()}
      </span>
    );
  }
  let slot: HTMLSpanElement;
  const [intersected, setIntersected] = createSignal(false);
  const ready = () => intersected() || options?.revealed();
  createIntersectionObserver(
    () => (ready() ? [] : [slot]),
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setIntersected(true);
      }
    },
    { rootMargin: "200px 0px" },
  );
  return (
    <span
      ref={(element) => {
        slot = element;
      }}
      class={className}
      aria-hidden={hidden}
    >
      <Show when={ready()}>{render()}</Show>
    </span>
  );
}
