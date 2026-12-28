import { registerWorkboardGatewayMethods } from "../gateway.js";
import { createGatewayMethodCapture } from "./gateway-method-capture.js";
import { createWorkboardSqliteTestStore } from "./sqlite-store.js";

/**
 * Small isolated harness for the Atlas service contract: an in-memory SQLite Workboard
 * store behind the real Gateway handlers. No live Gateway, files or network.
 */
export function createAtlasServiceAdapter() {
  const store = createWorkboardSqliteTestStore();
  const { api, methods, invoke: invokeRaw } = createGatewayMethodCapture();
  registerWorkboardGatewayMethods({ api, store, openReview: { enabled: () => false } });
  const invoke = async (method: string, params: Record<string, unknown> = {}) => {
    const fullMethod = method.startsWith("workboard.") ? method : `workboard.${method}`;
    const respond = await invokeRaw(fullMethod, params);
    const [ok, data, error] = respond.mock.calls[0] ?? [];
    return { ok: ok === true, data, error };
  };
  return { store, methods, invoke };
}
