import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";

const prefix = "ui.docreview.";
const sizes = {
  docs: { label: "Documents width", de: "Breite der Dokumentliste", min: 180, max: 440 },
  remarks: { label: "Remarks width", de: "Breite der Anmerkungen", min: 240, max: 520 },
  stack: { label: "Remarks height", de: "Höhe der Anmerkungen", min: 96, max: 540 },
  bottom: { label: "Review controls height", de: "Höhe der Bearbeitungsleiste", min: 96, max: 480 },
};
type Panel = keyof typeof sizes;
type Field = Panel | "collapsed";

export function mountReviewLayout(
  root: ShadowRoot,
  host: Pick<ControlUiHost, "request" | "locale"> & { ui: Pick<ControlUiHost["ui"], "showToast"> },
  signal: AbortSignal,
) {
  const german = host.locale?.toLowerCase().startsWith("de");
  const doc = root.ownerDocument;
  const shell = root.querySelector<HTMLElement>(".app-shell")!;
  const composer = root.querySelector<HTMLElement>(".composer")!;
  const bottom = doc.createElement("div");
  bottom.id = "review-bottom";
  const bar = doc.createElement("div");
  bar.className = "bottom-bar";
  composer.before(bar, bottom);
  bottom.append(composer, root.querySelector(".doc-actions")!);
  const errorNote = bottom.querySelector('[data-slot="writeback-error"]');
  if (errorNote) {
    bar.before(errorNote);
  }
  const toggle = doc.createElement("button");
  toggle.id = "toggle-bottom";
  toggle.type = "button";
  toggle.setAttribute("aria-controls", bottom.id);
  bar.append(toggle);

  const changed = new Set<Field>();
  let pending = Promise.resolve();
  function save(field: Field, value: number | boolean) {
    changed.add(field);
    pending = pending
      .then(async () => {
        if (signal.aborted) {
          return;
        }
        const response = await host.request<{ status: string }>("users.prefs.set", {
          entries: { [prefix + field]: value },
        });
        if (response.status !== "ok") {
          throw new Error("Layout not saved");
        }
      })
      .catch(() => {
        if (!signal.aborted) {
          host.ui.showToast({
            message: german
              ? "OpenReview-Layout konnte nicht gespeichert werden."
              : "OpenReview layout could not be saved.",
            severity: "error",
            placement: "background",
          });
        }
      });
  }

  function collapse(value: boolean) {
    shell.classList.toggle("bottom-collapsed", value);
    toggle.setAttribute("aria-expanded", String(!value));
    toggle.textContent = german
      ? value
        ? "Bearbeitungsleiste anzeigen ▴"
        : "Bearbeitungsleiste ausblenden ▾"
      : value
        ? "Show review controls ▴"
        : "Hide review controls ▾";
  }
  collapse(false);
  toggle.addEventListener("click", () => {
    const value = !shell.classList.contains("bottom-collapsed");
    collapse(value);
    save("collapsed", value);
  });

  const setters = new Map<Panel, (value: number) => void>();
  const panels: Panel[] = ["docs", "remarks", "stack", "bottom"];
  for (const id of panels) {
    const { label, min, max } = sizes[id];
    const horizontal = id === "stack" || id === "bottom";
    const pane =
      id === "bottom"
        ? bottom
        : shell.querySelector<HTMLElement>(id === "docs" ? ".pane-docs" : ".pane-remarks")!;
    const handle = doc.createElement("div");
    handle.dataset.resize = id;
    handle.tabIndex = 0;
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-label", german ? sizes[id].de : label);
    handle.setAttribute("aria-orientation", horizontal ? "horizontal" : "vertical");
    handle.setAttribute("aria-valuemin", String(min));
    handle.setAttribute("aria-valuemax", String(max));
    if (id === "bottom") {
      bar.prepend(handle);
    } else {
      shell.append(handle);
    }
    const measure = () => (horizontal ? pane.offsetHeight : pane.offsetWidth);
    const describe = () => handle.setAttribute("aria-valuenow", String(measure()));
    const Resize = doc.defaultView?.ResizeObserver;
    if (Resize) {
      const observer = new Resize(() => {
        if (handle.offsetWidth) {
          describe();
        }
      });
      observer.observe(pane);
      signal.addEventListener("abort", () => observer.disconnect(), { once: true });
    }
    handle.addEventListener("focus", describe);
    const prop = "--review-" + id;
    const apply = (value: number) => {
      const size = Math.round(Math.max(min, Math.min(max, value)));
      shell.style.setProperty(prop, size + "px");
      handle.setAttribute("aria-valuenow", String(size));
      return size;
    };
    setters.set(id, apply);
    const direction = id === "docs" ? 1 : -1;
    handle.addEventListener("keydown", (event) => {
      const decrease = horizontal ? "ArrowUp" : "ArrowLeft";
      const increase = horizontal ? "ArrowDown" : "ArrowRight";
      if (![decrease, increase, "Home", "End"].includes(event.key)) {
        return;
      }
      event.preventDefault();
      const value =
        event.key === "Home"
          ? min
          : event.key === "End"
            ? max
            : measure() + direction * (event.key === increase ? 16 : -16);
      save(id, apply(value));
    });
    const position = (event: PointerEvent) => (horizontal ? event.clientY : event.clientX);
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !event.isPrimary) {
        return;
      }
      event.preventDefault();
      const start = position(event);
      const initial = measure();
      const prior = shell.style.getPropertyValue(prop);
      handle.setPointerCapture(event.pointerId);
      const preview = (move: PointerEvent) => {
        if (move.pointerId === event.pointerId) {
          apply(initial + direction * (position(move) - start));
        }
      };
      const rollback = () => {
        shell.style.setProperty(prop, prior);
        describe();
        clear();
      };
      function clear() {
        handle.removeEventListener("pointermove", preview);
        handle.removeEventListener("pointerup", commit);
        handle.removeEventListener("lostpointercapture", rollback);
      }
      const commit = (end: PointerEvent) => {
        if (end.pointerId !== event.pointerId) {
          return;
        }
        clear();
        save(id, apply(initial + direction * (position(end) - start)));
      };
      handle.addEventListener("pointermove", preview);
      handle.addEventListener("pointerup", commit);
      handle.addEventListener("lostpointercapture", rollback);
    });
  }
  const fields: Field[] = [...setters.keys(), "collapsed"];
  void host
    .request<{ status: string; entries: Record<string, unknown> }>("users.prefs.get", {
      keys: fields.map((key) => prefix + key),
    })
    .then(({ status, entries }) => {
      if (signal.aborted || status !== "ok") {
        return;
      }
      for (const field of fields) {
        if (changed.has(field)) {
          continue;
        }
        const value = entries[prefix + field];
        if (field === "collapsed") {
          collapse(value === true);
        } else if (typeof value === "number" && Number.isFinite(value)) {
          setters.get(field)?.(value);
        }
      }
    })
    .catch(() => {});
}
