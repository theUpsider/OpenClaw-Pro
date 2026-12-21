import type { ViteUserConfig } from "vitest/config";
import { gatewayDatabaseWorkerTestFiles } from "./vitest.gateway-server-paths.mjs";
import { matchesVitestGlob } from "./vitest.pattern-file.ts";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";

export function createGatewayDatabaseWorkersVitestConfig(
  env?: Record<string, string | undefined>,
): ViteUserConfig {
  const config = createScopedVitestConfig(gatewayDatabaseWorkerTestFiles, {
    dir: ".",
    env,
    environment: "node",
    fileParallelism: true,
    intersectIncludeFile: true,
    isolate: false,
    name: "gateway-database-workers",
    passWithNoTests: true,
    pool: "forks",
    useNonIsolatedRunner: true,
  });
  const chatTest = "src/gateway/chat-auth-readiness.integration.test.ts";
  if (
    !config.test?.include?.some((pattern) => matchesVitestGlob(chatTest, pattern)) ||
    config.test.exclude?.some((pattern) => matchesVitestGlob(chatTest, pattern))
  ) {
    return config;
  }
  return {
    ...config,
    plugins: [
      ...(config.plugins ?? []),
      import("../../ui/config/control-ui-locales.ts").then(({ controlUiLocaleModulesPlugin }) =>
        controlUiLocaleModulesPlugin(),
      ),
    ],
  };
}

export default createGatewayDatabaseWorkersVitestConfig();
