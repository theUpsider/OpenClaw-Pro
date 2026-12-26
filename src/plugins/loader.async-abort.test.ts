import { afterEach, expect, it, vi } from "vitest";
import { isPluginRegistryLoadInFlight } from "./loader-cache.js";
import type { PluginLoadOptions } from "./loader-types.js";
import { loadOpenClawPluginsAsync } from "./loader.js";
import {
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "./loader.test-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetPluginLoaderTestStateForTest();
});

type K1TestGlobals = { openClawK1Registered?: string[] };
const testGlobals = globalThis as K1TestGlobals;

afterEach(() => {
  delete testGlobals.openClawK1Registered;
});

/** Each plugin's registration body runs when its candidate step loads the module. */
function writeInventory(registrations: Record<string, string>): PluginLoadOptions {
  useNoBundledPlugins();
  const plugins = Object.entries(registrations).map(([id, registration]) =>
    writePlugin({ id, registration }),
  );
  return {
    config: {
      plugins: {
        allow: plugins.map((plugin) => plugin.id),
        load: { paths: plugins.map((plugin) => plugin.file) },
        slots: { memory: "none" },
        entries: Object.fromEntries(plugins.map((plugin) => [plugin.id, { enabled: true }])),
      },
    },
    activate: false,
    cache: false,
  };
}

it("stops a cancelled generation run at its next step boundary and releases the load slot", async () => {
  const registered: string[] = [];
  testGlobals.openClawK1Registered = registered;
  const controller = new AbortController();
  const options: PluginLoadOptions = {
    ...writeInventory(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `abort-cancel-${index}`,
          `globalThis.openClawK1Registered.push(${JSON.stringify(`abort-cancel-${index}`)});`,
        ]),
      ),
    ),
    signal: controller.signal,
  };
  const reason = new Error("replacement drain cancelled");
  // Runs in the first turn the run gives back, while it is parked at a step boundary.
  setImmediate(() => controller.abort(reason));

  await expect(loadOpenClawPluginsAsync(options)).rejects.toBe(reason);

  // No candidate registered after the abort, and the generator's finally released its slot.
  expect(registered).toEqual([]);
  expect(isPluginRegistryLoadInFlight(options)).toBe(false);
});
