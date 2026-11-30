import { createMemo, onCleanup } from "solid-js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lit/solid-bridge.ts";
import {
  renderComposerVoiceButtonSolid as ComposerVoiceButton,
  renderMicrophonePickerSolid as MicrophonePicker,
} from "../pages/chat/components/chat-composer-controls.tsx";
import { ActiveDictationStatus } from "../pages/chat/components/composer-dictation-status.tsx";
import { DirectDictationControl } from "../pages/chat/composer-direct-dictation.ts";
import "../styles/chat/composer.css";
import "../styles/chat/composer-surface.css";

export type PluginDictationControlProps = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  inputDeviceId: string | undefined;
  enabled: boolean;
  disabledReason: string | undefined;
  accessibleLabel: string;
  onStart: () => void;
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
  onStateChange: (state: { active: boolean }) => void;
};

const OWNER_KEY = "plugin-dictation";

function PluginDictationControlContent(props: PluginDictationControlProps) {
  let active = false;
  let alive = true;
  // The composer's direct-tap dictation without Talk (as in New Session and Side chat).
  // A transcript-only target turns its commit into one plugin callback.
  const control = new DirectDictationControl({
    textarea: {
      captureSelection: () => props.onStart(),
      previewTranscript: () => undefined,
      insertTranscript: (_place, transcript) => {
        const text = transcript.trim();
        if (text) {
          props.onTranscript(text);
        }
        return null;
      },
    },
    getClient: () => props.client,
    isConnected: () => props.connected,
    canCommit: () => props.enabled,
    onMessage: () => undefined,
    onError: (message) => {
      if (alive) {
        props.onError(message);
      }
    },
    onSubmit: () => undefined,
  });
  // oxlint-disable-next-line solid/reactivity -- Owner receipts are events; each reads current props.
  const stopStateChanges = control.subscribe(() => {
    // Disposal settles the capture and must not call back into a retired mount.
    if (alive && control.active !== active) {
      active = control.active;
      props.onStateChange({ active });
    }
  });
  // Owner receipts reach rendering through a projection, never a write inside a computation.
  const dictation = projectOwner(control, (owner) => owner);
  onCleanup(() => {
    alive = false;
    stopStateChanges();
    dictation.dispose();
    control.dispose();
  });
  // Dictation admission reads these inputs synchronously; a changed input re-prepares it.
  const presentation = createMemo(() => {
    dictation.revision();
    void props.client;
    void props.connected;
    void props.enabled;
    return control.prepare(OWNER_KEY, props.inputDeviceId);
  });
  const microphonePicker = <MicrophonePicker {...presentation().voice.microphonePicker} />;
  return (
    <span class="plugin-dictation-control">
      <ComposerVoiceButton
        {...presentation().voice}
        idleLabel={props.accessibleLabel}
        submitDisabledReason={props.enabled ? null : (props.disabledReason ?? null)}
        microphonePicker={microphonePicker}
      />
      <ActiveDictationStatus
        readDictation={() => {
          dictation.revision();
          return control.dictation;
        }}
      />
    </span>
  );
}

export const PluginDictationControl = defineSolidBridge<PluginDictationControlProps>(
  "openclaw-plugin-dictation-control",
  PluginDictationControlContent,
  {
    properties: {
      client: { default: null, attribute: false },
      connected: { default: false, attribute: false },
      inputDeviceId: { default: undefined, attribute: false },
      enabled: { default: false, attribute: false },
      disabledReason: { default: undefined, attribute: false },
      accessibleLabel: { default: "", attribute: false },
      onStart: { default: () => undefined, attribute: false },
      onTranscript: { default: () => undefined, attribute: false },
      onError: { default: () => undefined, attribute: false },
      onStateChange: { default: () => undefined, attribute: false },
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-plugin-dictation-control": SolidBridgeElement<PluginDictationControlProps>;
  }
}
