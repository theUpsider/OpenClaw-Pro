export type PromptMode = "full" | "minimal" | "none";
export type SilentReplyPromptMode =
  | "generic"
  | "none"
  /** A person is waiting in this conversation: ask for a short status line instead of a bare silent token. */
  | "status-line";

export type SystemPromptRuntimeInfo = {
  agentId?: string;
  agentName?: string;
  sessionKey?: string;
  sessionId?: string;
  sessionUrl?: string;
  gitCoauthorPrompt?: string;
  host?: string;
  os?: string;
  arch?: string;
  node?: string;
  model?: string;
  defaultModel?: string;
  shell?: string;
  channel?: string;
  chatType?: string;
  capabilities?: string[];
  customInlineButtonHint?: boolean;
  repoRoot?: string;
  activeNode?: string;
  activeNodeIdentity?: "requester" | "unknown";
  blind?: boolean;
};
