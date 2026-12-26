// Workboard test API exposes only the plugin's real entry points to core-level suites,
// which must not reach into extensions/<id>/src.
export { createWorkboardSqliteTestStore } from "./src/test/sqlite-store.js";
export { createWorkboardTools } from "./src/tools.js";
export { resolveAgentWorkboardWorkspaceRuntime } from "./src/workspace-access.js";
