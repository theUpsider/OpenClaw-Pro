---
summary: "messages.* delivery, prefixes, ack reactions, queueing, TTS, and talk.* defaults"
read_when:
  - Tuning reply prefixes, ack reactions, or the message queue
  - Configuring text-to-speech output
  - Setting Talk mode defaults
title: "Configuration — messages and talk"
---

`messages.*` delivery behaviour, text-to-speech, and the `talk.*` defaults for Talk mode.

## Messages

```json5
{
  messages: {
    responsePrefix: "🦞", // or "auto"
    ackReaction: "👀",
    ackReactionScope: "group-mentions", // group-mentions | group-all | direct | all | off | none
    queue: {
      mode: "steer", // steer (default) | followup | collect | interrupt
      allowCollaborativeSteering: true, // default; set false to separate participants’ turns
      cap: 20,
      drop: "summarize", // old | new | summarize (default)
      byChannel: {
        whatsapp: "followup",
        telegram: "followup",
      },
    },
    inbound: {
      debounceMs: 2000, // 0 disables ordinary burst batching
      byChannel: {
        whatsapp: 5000,
        slack: 1500,
      },
    },
  },
}
```

### Response prefix

Per-channel/account overrides: `channels.<channel>.responsePrefix`, `channels.<channel>.accounts.<id>.responsePrefix`.

Resolution (most specific wins): account → channel → global. `""` disables and stops cascade. `"auto"` derives `[{identity.name}]`.

**Template variables:**

| Variable          | Description            | Example                     |
| ----------------- | ---------------------- | --------------------------- |
| `{model}`         | Short model name       | `claude-opus-4-6`           |
| `{modelFull}`     | Full model identifier  | `anthropic/claude-opus-4-6` |
| `{provider}`      | Provider name          | `anthropic`                 |
| `{thinkingLevel}` | Current thinking level | `high`, `low`, `off`        |
| `{identity.name}` | Agent identity name    | (same as `"auto"`)          |

Variables are case-insensitive. `{think}` is an alias for `{thinkingLevel}`.

### Ack reaction

- Defaults to active agent's `identity.emoji`, otherwise `"👀"`. Set `""` to disable.
- Per-channel overrides are supported by Discord, Matrix, Slack, and Telegram: `channels.<channel>.ackReaction`, `channels.<channel>.accounts.<id>.ackReaction`. For other channels that support acknowledgment reactions, use `messages.ackReaction` instead.
- Resolution order: account → channel → `messages.ackReaction` → identity fallback.
- WhatsApp is the exception to both rules above. It takes the emoji and scope from `messages.ackReaction` and `messages.ackReactionScope` only, and sends no acknowledgment at all when `messages.ackReaction` is unset, so the identity fallback never applies there. Setting `channels.whatsapp.reactionLevel` (or the per-account form) to `"off"` still suppresses every automatic reaction, acknowledgments included. See [WhatsApp acknowledgment reactions](/channels/whatsapp#acknowledgment-reactions).
- Scope: `group-mentions` (default), `group-all`, `direct`, `all`, or `off`/`none` (disables ack reactions entirely).
- `group-mentions` acks group messages that mention the agent, including in groups with `requireMention: false`. Use `group-all` to ack every group message.
- `messages.statusReactions.enabled`: enables lifecycle status reactions on Slack, Discord, Signal, Telegram, and WhatsApp.
  On Discord, unset keeps status reactions enabled when ack reactions are active.
  On Slack, Signal, Telegram, and WhatsApp, set it explicitly to `true` to enable lifecycle status reactions.
  Supported channels use the quiet lifecycle: one working reaction (👀) for the whole turn, then ✅ on success or ❌ on error, with no intermediate activity emoji. The working reaction is 👀 regardless of `messages.ackReaction`. Telegram cannot render ✅/❌ and substitutes a supported emoji instead.
  Slack uses its native assistant thread status and rotating loading messages for progress by default, alongside the quiet reaction.

### Queue

- `mode`: queue strategy for inbound messages that arrive while a session run is active. Default: `"steer"`.
  - `steer`: inject the new prompt into the active run.
  - `followup`: run the new prompt after the active run finishes.
  - `collect`: batch compatible messages and run them together later. Messages with separate durable ingress admission (including Discord and Telegram) stay in separate followup turns; compatible Gateway `chat.send` inputs can still combine. See [Queue modes](/concepts/queue#queue-modes).
  - `interrupt`: abort the active run before starting the newest prompt.
- `collaborativeSteeringFallback`: `"queue"` (default) queues another person’s blocked steer as their own turn, without a status notice. `"reject"` preserves strict refusal and requires a fresh `/followup` request. Neither value grants access or enables collaborative steering.
- `allowCollaborativeSteering`: defaults to `true`. An explicit `false` with quiet fallback queues another person’s input quietly for a new turn under the submitter’s identity and current policy. When set to `true`, admitted human input in the same conversation may steer under the active turn's original identity and prepared permissions, even when the message author has fewer permissions. Ordinary guidance from the same requester in the same conversation retains the running turn’s prepared permissions without replacing its capabilities or tool bindings. Queue modes, current access, live execution authority, execution-setting checks, and explicit cross-session `sessions_send(mode="steer")` authorization remain authoritative. See [Steering scope](/concepts/queue-steering#scope).
- The queue uses a built-in 500ms debounce for steer, followup, and collect batching.
- `cap`: maximum queued messages before the drop policy applies. Default: `20`.
- `drop`: strategy when the cap is exceeded. `"summarize"` (default) runs the oldest entries together as one combined turn that keeps every message whole; `"old"` drops oldest entries; `"new"` rejects the newest item.
- `byChannel`: per-channel `mode` overrides keyed by provider id.
- `debounceMsByChannel`: per-channel debounce overrides in milliseconds, keyed by provider id.

Collaborative steering defaults to `true` at runtime without writing a separate queue override during configuration creation, reads, or Doctor repair. Explicit `true` and `false`, including included values and values persisted by earlier versions, are preserved. Set it to `false` to keep participants’ executions separate. See [config repairs](/gateway/doctor/config-migrations).

Use `messages.inbound.debounceMs` for the global pre-queue debounce window.

### Inbound debounce

Batches rapid text-only messages from the same sender into a single agent turn after a quiet window. Media/attachments flush immediately. Control commands bypass debouncing.

- `messages.inbound.byChannel.<channel>` overrides `messages.inbound.debounceMs`.
- With neither set, Telegram uses `300` milliseconds; other channels have no generic debounce delay.
- `0` disables ordinary burst batching. Telegram still automatically assembles near-limit long-paste fragments, allowing up to `1500` milliseconds for continuations.

Batching is a bounded timing heuristic, not a guarantee that every part of a long message becomes one turn. See [Inbound debouncing](/concepts/messages#inbound-debouncing) and [Telegram inbound text batching](/channels/telegram/messaging#inbound-text-batching).

### Other message keys

- `channels.whatsapp.responsePrefix`: outbound WhatsApp reply prefix. Doctor moves the retired inbound `messagePrefix` value here only when this current value is unset.
- `messages.visibleReplies`: controls visible source replies across direct, group, and channel conversations (`"message_tool"` requires `message(action=send)` for visible output; `"automatic"` posts normal replies as before).
- `messages.usageTemplate` / `messages.responseUsage`: custom `/usage` footer template and default per-reply usage mode (`off | tokens | full`, plus legacy `on` alias for `tokens`).
- `messages.groupChat.mentionPatterns` / `historyLimit`: group-message mention triggers and history window sizing.

### TTS (text-to-speech)

```json5
{
  tts: {
    auto: "off", // off (default) | always | inbound | tagged
    mode: "final", // final | all
    provider: "elevenlabs",
    summaryModel: "openai/gpt-5.4-mini",
    modelOverrides: { enabled: true },
    maxTextLength: 4000,
    timeoutMs: 30000,
    providers: {
      elevenlabs: {
        apiKey: "example-elevenlabs-api-key",
        baseUrl: "https://api.elevenlabs.io",
        speakerVoiceId: "voice_id",
        modelId: "eleven_multilingual_v2",
        seed: 42,
        applyTextNormalization: "auto",
        languageCode: "en",
        voiceSettings: {
          stability: 0.5,
          similarityBoost: 0.75,
          style: 0.0,
          useSpeakerBoost: true,
          speed: 1.0,
        },
      },
      microsoft: {
        speakerVoice: "en-US-MichelleNeural",
        lang: "en-US",
        outputFormat: "audio-24khz-48kbitrate-mono-mp3",
      },
      openai: {
        apiKey: "example-openai-api-key",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o-mini-tts",
        speakerVoice: "coral",
      },
    },
  },
}
```

The global preferences path is machine state (default
`~/.openclaw/settings/tts.json`; override with `OPENCLAW_TTS_PREFS`). Advanced
multi-agent setups can set `agents.entries.<id>.tts.prefsPath` for distinct
per-agent preference stores.

- `auto` controls the default auto-TTS mode: `off`, `always`, `inbound`, or `tagged`. `/tts on|off` can override local prefs, and `/tts status` shows the effective state.
- `summaryModel` overrides `agents.defaults.model.primary` for auto-summary.
- `modelOverrides` is enabled by default (`enabled !== false`); `modelOverrides.allowProvider` is opt-in.
- API keys fall back to `ELEVENLABS_API_KEY`/`XI_API_KEY` and `OPENAI_API_KEY`.
- Bundled speech providers are plugin-owned. If `plugins.allow` is set, include each TTS provider plugin you want to use, for example `microsoft` for Edge TTS. The legacy `edge` provider id is accepted as an alias for `microsoft`.
- `providers.openai.baseUrl` overrides the OpenAI TTS endpoint. Resolution order is config, then `OPENAI_TTS_BASE_URL`, then `https://api.openai.com/v1`.
- When `providers.openai.baseUrl` points to a non-OpenAI endpoint, OpenClaw treats it as an OpenAI-compatible TTS server and relaxes model/voice validation.

---

## Talk

Defaults for Talk mode (macOS/iOS/Android and the browser Control UI).

```json5
{
  talk: {
    agentId: "ops",
    provider: "elevenlabs",
    providers: {
      elevenlabs: {
        speakerVoiceId: "elevenlabs_voice_id",
        voiceAliases: {
          Clawd: "EXAVITQu4vr4xnSDxMaL",
          Roger: "CwhRBWXzGAHq8TQ4Fs17",
        },
        modelId: "eleven_multilingual_v2",
        outputFormat: "mp3_44100_128",
        apiKey: "elevenlabs_api_key",
      },
      mlx: {
        modelId: "mlx-community/Soprano-80M-bf16",
      },
      system: {},
    },
    consultThinkingLevel: "low",
    consultFastMode: true,
    speechLocale: "ru-RU",
    silenceTimeoutMs: 1500,
    interruptOnSpeech: true,
    realtime: {
      provider: "openai",
      providers: {
        openai: {
          model: "gpt-realtime-2.1",
          speakerVoice: "cedar",
        },
      },
      instructions: "Speak warmly and keep answers brief.",
      mode: "realtime", // realtime | stt-tts | transcription
      transport: "webrtc", // webrtc | provider-websocket | gateway-relay | managed-room
      vadThreshold: 0.5,
      silenceDurationMs: 500,
      prefixPaddingMs: 300,
      reasoningEffort: "medium",
      brain: "agent-consult", // agent-consult | direct-tools | none
    },
    ohrInbox: {
      url: "http://127.0.0.1:8090/ohr/inbox/talk",
      token: { source: "env", provider: "default", id: "OHR_INBOX_TOKEN" },
    },
  },
}
```

- `talk.provider` must match a key in `talk.providers` when multiple Talk providers are configured.
- `talk.agentId` owns Talk sessions created without an explicit agent-scoped session key. Session-scoped Talk calls continue to use the agent encoded in that key. Doctor may create a minimal `talk` block containing only this owner for an existing multi-agent config.
- Legacy flat Talk keys (`talk.voiceId`, `talk.voiceAliases`, `talk.modelId`, `talk.outputFormat`, `talk.apiKey`) are compatibility-only. Run `openclaw doctor --fix` to rewrite persisted config into `talk.providers.<provider>`.
- Voice IDs fall back to `ELEVENLABS_VOICE_ID` or `SAG_VOICE_ID` (macOS Talk client behavior).
- `providers.*.apiKey` accepts plaintext strings or SecretRef objects.
- `ELEVENLABS_API_KEY` fallback applies only when no Talk API key is configured.
- `providers.*.voiceAliases` lets Talk directives use friendly names.
- `providers.mlx.modelId` selects the Hugging Face repo used by the macOS local MLX helper. If omitted, macOS uses `mlx-community/Soprano-80M-bf16`.
- macOS MLX playback runs through the bundled `openclaw-mlx-tts` helper when present, or an executable on `PATH`; `OPENCLAW_MLX_TTS_BIN` overrides the helper path for development.
- `consultThinkingLevel` controls the thinking level for the full OpenClaw agent run behind Control UI Talk realtime `openclaw_agent_consult` calls. Leave unset to preserve normal session/model behavior.
- `consultFastMode` sets a one-shot fast-mode override for Control UI Talk realtime consults without changing the session's normal fast-mode setting.
- `speechLocale` sets the BCP 47 locale id used by Android, iOS, and macOS Talk speech recognition and by the iOS system-voice fallback. Android also uses its language component to guide realtime input transcription. Leave unset to use the device default.
- `silenceTimeoutMs` controls how long Talk mode waits after user silence before it sends the transcript. Unset keeps the platform default pause window (`700 ms on macOS and Android, 900 ms on iOS`).
- `realtime.instructions` appends provider-facing system instructions to OpenClaw's built-in realtime prompt, so voice style can be configured without losing default `openclaw_agent_consult` guidance.
- `realtime.vadThreshold` sets the provider voice-activity threshold from `0` (most sensitive) to `1` (least sensitive). Unset keeps the provider default.
- `realtime.silenceDurationMs` sets the positive whole-number silence window before the provider commits a realtime user turn. Unset keeps the provider default.
- `realtime.prefixPaddingMs` sets the non-negative whole-number amount of audio retained before detected speech begins. Unset keeps the provider default.
- `realtime.reasoningEffort` sets the provider-specific reasoning level for realtime sessions. Unset keeps the provider default.
- `realtime.consultRouting`: `"provider-direct"` (default) preserves direct provider replies when the realtime provider produces a final user transcript without `openclaw_agent_consult`. `"force-agent-consult"` routes the finalized request through OpenClaw instead.
- `ohrInbox` (off by default) delivers Talk answers to an Ohr inbox. When `ohrInbox.url` is set, every consult answer of a gateway-relay Talk session is posted to that URL for the device that started the call when the session closes. A close with `disposition: "detach"` (including disconnects, provider failures, and expiry) also posts an answer that finishes after the close. The answer always stays in the conversation. [Ohr inbox delivery by answer state](#ohr-inbox-delivery-by-answer-state) lists every case.
  - Delivery rule: an answer is never lost. No realtime provider confirms that the device played a whole answer: an accepted tool result, a provider socket write, or a result the provider queued during a reconnect is not proof of speech. So an answer the device already heard live is offered as well, and the device may hear it again from the inbox. `disposition: "abort"` cancels the consults that are still running. For each canceled consult the Gateway first checks the conversation: an answer that was already saved, for example one whose live update failed, keeps its inbox record and is offered. That record then holds the saved answer, so a later close or a Gateway restart offers only that answer, never one the canceled consult still saves afterwards. Otherwise the record is deleted, and an answer the consult still saves afterwards is never offered. The close returns only after those checks and deletes finished, and fails with an error if a delete failed, because a later start could then still deliver that answer. On providers with continuous output (for example GPT-Live), `talk.session.cancelOutput` ends the session with this abort; on other providers it cancels the running consults the same way, returns after their inbox records are deleted, and keeps the session open. When the provider cancels a consult's tool call itself (for example Google Live), that consult is canceled the same way, the session stays open, and a later close waits for its record delete. `talk.session.steer` with `mode: "cancel"` cancels the running consult the same way and returns after its record is checked and deleted; when a later stop step fails after the consult was canceled, for example stopping one of its subagents, the request reports that error only after the same check and delete. That check starts as soon as the consult is canceled, not once the remaining stop steps finished, so an answer the canceled consult saves while they still run is never offered. A cancellation deletes the inbox record only of a consult it actually canceled: a consult that is already finishing cannot be canceled, so it keeps its record and its answer is offered once saved. A cancellation never touches a consult the session no longer controls, for example one still running after the provider reconnected: that answer is offered once it is saved. A consult that answers more than once, for example after steering, sends all its answers as one entry once it ended, in the order they were saved, also when they were saved in different transcripts of the conversation. The inbox gets at most one entry per run, because every offer and retry for a run uses the same key.
  - A consult starts only after the Gateway recorded in its state database that the answer is owed to the inbox; if that write fails, the consult fails with an error instead of running without a recoverable inbox copy. If the answer's own write fails, delivery runs from memory, and the Gateway retries the write with each delivery attempt, also after a restart in the same process, and when it shuts down, also while a delivery waits for its next retry, until the state database holds the answer or the inbox acknowledged it. At shutdown the Gateway waits for Talk sessions to close and for any answer transfers already in progress to finish before it writes the remaining answers from memory. This includes answers from sessions whose provider closed or whose client disconnected before shutdown. That write replaces an entry a start recovered from the record or the transcripts while the answer was held in memory, because the answer in memory carries every answer of a consult that answered more than once, so storage that recovers before a restart keeps even an answer no transcript holds. The next Gateway start also recovers the answer from every transcript of the conversation, including the ones it moved to after compaction, so a restart does not lose it. A run that ends without announcing an answer is checked against those transcripts too, so an answer saved before a failed live update is still offered. A record whose run has not committed an answer, or whose transcripts could not all be read, is never dropped; each start checks the conversation again.
  - Request: `POST` JSON `{ deviceId, key, kind: "result", sessionKey, runId, text, createdAtMs }` with `Idempotency-Key: <key>`, `X-Device-Id`, and `Authorization: Bearer <token>` when `ohrInbox.token` is set. `key` (`rtd1-…`) stays the same for every retry, so the inbox deduplicates by it.
  - Any `2xx` acknowledges the entry. Network errors, timeouts, `408`, `429`, and `5xx` retry with the same key after 0.25 s, 2 s, 10 s, and 60 s, then every 5 min until the inbox answers; other statuses (including redirects) and a changed or unset `ohrInbox.url` keep the entry with one warning and retry it every 5 min, so restoring the original inbox or fixing the rejection resumes delivery. An entry is never deleted before the inbox acknowledges it, and it is never sent to a different URL. Pending entries are written to the Gateway state database before delivery starts, so a Gateway restart resumes them, even when `ohrInbox.url` is unset at that start; they are sent once the original URL is configured again. At most four deliveries run at once. Delivered keys are remembered for 30 days, so a repeated answer is not offered again.
  - The Gateway cannot guarantee an answer is heard exactly once: a device can play it and crash before acknowledging playback through the inbox. Playback acknowledgment stays with the inbox's existing `X-Ohr-Key` protocol.
  - `ohrInbox.token` accepts a plaintext string or a SecretRef. The URL and token are never logged.

### Ohr inbox delivery by answer state

How each consult answer of an inbox-bound gateway-relay session reaches the inbox. Running means no answer is saved yet; finished means the answer is saved in the conversation; failed means the run ended without one. Every offered answer reaches the inbox at least once, as at most one entry per run; a run that answered more than once sends all its answers, in the order they were saved, in that entry. The table holds for every agent runtime, including ACP sessions, for consults through chat as well as native provider delegations. A consult's own save also counts as failed when a plugin's `before_message_write` hook blocks it, or when the conversation's session is gone or was replaced before the save.

| Event                                                                                                | Running                                                                                                                      | Finished                                                                                                                                                                                                                                                                                                                                                              | Failed                                                                                        |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Session open, answer spoken live                                                                     | Record kept                                                                                                                  | Record kept; once the consult ends it holds the run's answers, also those whose own save failed; live speech never counts as delivery                                                                                                                                                                                                                                 | Record deleted after every transcript was read                                                |
| Close with `disposition: "detach"`, disconnect, expiry, or provider failure                          | Offered once the consult ends                                                                                                | Offered                                                                                                                                                                                                                                                                                                                                                               | Record deleted after every transcript was read                                                |
| Close with `disposition: "abort"`, or `talk.session.cancelOutput` ending a continuous-output session | Run canceled; record deleted before the close returns; never offered, even if it still saves                                 | Offered before the close returns, also when its live update failed or the abort canceled its run after it saved                                                                                                                                                                                                                                                       | Record deleted after every transcript was read                                                |
| `talk.session.cancelOutput` on other providers                                                       | Run canceled; record deleted before the request returns; never offered, even if it still saves                               | Record kept with the saved answer, also when the cancellation canceled its run after it saved; a later save is never offered, also not after a restart                                                                                                                                                                                                                | Record deleted after every transcript was read                                                |
| `talk.session.steer` with `mode: "cancel"`                                                           | Run canceled; record deleted before the request returns or reports a later stop error; never offered, even if it still saves | Record kept with the saved answer, also when the cancellation canceled its run after it saved; a later save is never offered, also not after a restart                                                                                                                                                                                                                | Record deleted after every transcript was read                                                |
| Provider cancels the consult's tool call (for example Google Live)                                   | Run canceled; record deleted, and a later close waits for that; never offered, even if it still saves                        | Record kept with the saved answer, also when the cancellation canceled its run after it saved; a later save is never offered, also not after a restart                                                                                                                                                                                                                | Record deleted after every transcript was read                                                |
| Provider reconnect, then any close or cancellation                                                   | Run keeps going; record kept; offered once the consult ends, also after an abort                                             | Record kept; offered at close                                                                                                                                                                                                                                                                                                                                         | Record deleted after every transcript was read                                                |
| Gateway restart or shutdown                                                                          | Record kept; offered once a start finds the saved answer                                                                     | Offered from the saved answer; nothing is sent after shutdown begins                                                                                                                                                                                                                                                                                                  | A remaining record is kept, never offered, and checked at each start                          |
| Storage or inbox failure                                                                             | Record write fails: the consult is refused                                                                                   | Consult's own save fails: still offered at close, in order among its saved answers, and the record stores it at once, so a restart recovers it, also before the consult ends; answer write fails: sent from memory and written again with each attempt and at shutdown until stored or acknowledged, the next start recovers it; inbox errors retry with the same key | Record delete fails: kept; an abort close reports an error, other cancellations log a warning |

Accepted limits: a transcript that cannot be read keeps the record until a start can read it. This holds back a run's answers even when some of them are saved in transcripts that can be read, because the inbox entry must carry all of them: the run's answers are sent, as one entry, only once every transcript of the conversation was read, and a transcript that never becomes readable holds them back for good. When a consult is canceled, the Gateway starts saving the cancellation time and the answers held in memory while it checks the conversation. It waits for that write to finish before updating or deleting the record. So when it then cannot delete the record or store the saved answer in it, a later start offers only the answers saved before the cancellation, merged in order with those from memory, never one the canceled consult saves afterwards; a record without such an answer stays and is checked again at each start. A saved answer the record could not store is still offered at close. Only when the cancellation could not store its cancellation time either can a later start deliver an answer the canceled consult saved afterwards. When the conversation cannot be read while a consult is canceled, or once it ended, the record keeps the answers held in memory and the cancellation time: a later start offers the answers saved before the cancellation, merged in order with those from memory, and never one the canceled consult saves afterwards. If the record cannot store them either, the close offers the answers held in memory. That check counts only answers saved before the millisecond the consult was canceled, also when the canceled consult saves another answer while the Gateway still reads the conversation; an answer the consult produced before the cancellation is still offered from memory. One without a save time is kept and offered, because the Gateway keeps an answer rather than risk losing it. A consult stopped outside these Talk cancellations, for example by `chat.abort`, is checked the same way at the moment it is stopped: an answer it saved before keeps its record and is offered, and an answer it still saves afterwards is never offered. No canceled consult, also not one stopped that way, shows an answer it produces after the cancellation in the chat, also not when a later close detaches; the answers it produced before the cancellation stay. When a consult's own save of an answer fails, also after a detaching close, the Gateway keeps that answer in memory, every answer of a consult that answered more than once in order: the record stores each as the Gateway keeps it, and a close returns only after that write finished and fails with an error if it failed; they join the run's entry in order among the saved answers, also when a restart finds only the earlier ones stored, the record stores that entry once the consult ends, and a detaching close that has not finished yet saves them to the conversation. An answer whose save a plugin's `before_message_write` hook blocked joins the entry the same way, but no close saves it to the conversation. `talk.client.steer` with `mode: "cancel"` decides a detached consult's record the same way as a relay cancellation, also after the detaching close finished. A Gateway restart recovers such an answer from the record, also before the consult ended; only when the record could store neither that answer nor the entry does a restart offer just the saved answers.
