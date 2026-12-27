import { createMemo, createSignal, onCleanup, type Accessor } from "solid-js";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { parseAgentSessionKey, resolveUiDefaultAgentId } from "../lib/sessions/session-key.ts";

type PluginSessionTarget = {
  context: ApplicationContext | null;
  sessionKey: string | null;
  agentId?: string;
};

/** The routing facts session-settings owners read from a chat pane, taken from the application. */
export function pluginSessionScope(context: ApplicationContext) {
  return {
    sessions: context.sessions,
    get hello() {
      return context.gateway.snapshot.hello;
    },
    get agentsList() {
      return context.agents.state.agentsList;
    },
  };
}

export function pluginSessionAgentId(context: ApplicationContext, target: PluginSessionTarget) {
  return (
    target.agentId ||
    (target.sessionKey ? parseAgentSessionKey(target.sessionKey)?.agentId : undefined) ||
    resolveUiDefaultAgentId(pluginSessionScope(context))
  );
}

/**
 * The live row of a plugin's target conversation. Dock conversations can be
 * outside the visible roster, so the session owner observes the row directly.
 */
export function observePluginSessionRow(
  target: PluginSessionTarget,
): Accessor<GatewaySessionRow | null> {
  const [revision, setRevision] = createSignal(0);
  const observation = createMemo(() => {
    const context = target.context;
    const key = target.sessionKey;
    if (!context || !key) {
      return undefined;
    }
    const agentId = pluginSessionAgentId(context, target);
    const observed = context.sessions.observeRow({ key, agentId }, () => {
      // observeRow seeds its listener synchronously inside this computation; publish the
      // change after the memo settles instead of writing a signal under an owned scope.
      queueMicrotask(() => setRevision((value) => value + 1));
    });
    onCleanup(() => observed.dispose());
    return observed;
  });
  return () => {
    revision();
    return observation()?.row ?? null;
  };
}
