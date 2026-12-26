import type { AgentPromptSurfaceKind } from "../plugins/types.js";
import { buildOpenClawToolFallbackText } from "./prompt-surface.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";

type SystemPromptToolListParams = {
  visibleTools: ReadonlyMap<string, string>;
  availableTools: ReadonlySet<string>;
  /** Deferred-schema directory text; a tool it already names gets no mirror line. */
  toolSchemaDirectoryPrompt?: string;
  codeModeActive?: boolean;
  promptSurface: AgentPromptSurfaceKind;
  acpSpawnRuntimeEnabled: boolean;
};

export type McpServerInstruction = {
  server: string;
  instructions: string;
};

/**
 * Render the tool list with stable core ordering and caller-provided names.
 *
 * The list is the session's tool SURFACE, not this turn's admission: a name is
 * listed when it is visible now or callable in the session (a curated
 * capability). A narrowing of the ADMITTED subset therefore no longer moves
 * these bytes, while a genuine capability change still does. The list sits ahead
 * of the conversation history, so any change here invalidates the whole cached
 * body; the tail `tools:[...]` array stays the authority for what is callable
 * this turn. Uncurated capability names, and any name the deferred-schema
 * directory already lists, stay owned by that directory instead of gaining a
 * duplicate line.
 *
 * Scope: this stabilizes admission changes only. When a tool stops being
 * constructed for a turn, the capability basis loses it too and the list moves
 * with it.
 */
export function buildSystemPromptToolLines(params: SystemPromptToolListParams): string[] {
  const { visibleTools, availableTools, promptSurface, acpSpawnRuntimeEnabled } = params;
  const coreToolSummaries: Record<string, string> = {
    read: "Read files",
    write: "Write files",
    edit: "Exact file edits",
    apply_patch: "Patch files",
    grep: "Search file contents",
    find: "Find files by glob",
    ls: "List directories",
    exec: params.codeModeActive
      ? "Run JavaScript Code Mode; call exact catalog tools from code"
      : promptSurface === "cli_backend"
        ? "Run shell on configured exec target"
        : "Run shell; pty for TTY CLIs",
    process: "Control background exec",
    web_search: "Web search",
    web_fetch: "Fetch/extract URL",
    browser: "Control browser",
    screen: "Drive operator web UI",
    theme: "List, select, and create appearance themes",
    terminal: "Manage operator-opened terminals (never open shells; input follows exec policy)",
    canvas: "Present/hide/navigate Canvas",
    nodes: "Paired node status/control/media",
    [AUTOMATIONS_TOOL_NAME]: "Schedule/wake automations (call it automations, never cron)",
    message: "Message/channel actions",
    conversations_list: "List exact external conversation addresses",
    conversations_send: "Send directly to an external conversation",
    conversations_turn: "Send and wait for one correlated external reply",
    openclaw: "Gateway restart/system setup/config",
    gateway: "Read this Gateway's config/schema; owner-only update/restart",
    agents_list: acpSpawnRuntimeEnabled
      ? "List allowed OpenClaw subagent ids; not ACP ids"
      : "List allowed subagent ids",
    sessions_list: "List visible sessions; filters/last",
    sessions_history: "Read visible session/subagent history",
    sessions_search: availableTools.has("sessions_history")
      ? "Search past sessions; use sessionKey with sessions_history"
      : "Search past sessions",
    sessions_send: "Message other session/subagent",
    sessions_spawn: acpSpawnRuntimeEnabled
      ? `Spawn subagent/ACP (ACP ids from acp.allowedAgents${availableTools.has("agents_list") ? ", not agents_list" : ""})`
      : "Spawn subagent",
    sessions_yield: "End turn; await subagent events",
    subagents: "Subagent status/cancel",
    session_status: "Session/model/usage/time/status; model override",
    skill_workshop: "Author reusable skills",
    skill_library: "Author personal-library skills",
    view_image: "",
    image_generate: "Generate/edit images",
  };

  const toolOrder = Object.keys(coreToolSummaries);
  const summaries: Record<string, string> = {
    ...coreToolSummaries,
    wait: "Resume a suspended Code Mode exec",
    image: "Analyze images",
    // Curated so a paired-node computer surface keeps its line when it is a
    // session capability rather than this turn's admission. Alphabetical extra
    // placement preserves the line order earlier surfaces already rendered.
    computer: "Drive a paired node's screen, keyboard, and mouse",
  };

  // Session-stable surface: names visible now, plus callable capabilities that
  // carry curated guidance. Bare capability names and names the deferred-schema
  // directory lists are excluded so that directory remains their only listing.
  const listedDeferred = new Set(
    /^Deferred tools: (.+)$/mu.exec(params.toolSchemaDirectoryPrompt ?? "")?.[1]?.split(", "),
  );
  const mirroredTools = new Set<string>(visibleTools.keys());
  for (const tool of availableTools) {
    if (summaries[tool] !== undefined && !listedDeferred.has(tool)) {
      mirroredTools.add(tool);
    }
  }
  const extraTools = [...mirroredTools].filter((tool) => !toolOrder.includes(tool));
  const enabledTools = toolOrder.filter((tool) => mirroredTools.has(tool));
  return [...enabledTools, ...extraTools.toSorted()].map((tool) => {
    const summary = summaries[tool];
    const name = visibleTools.get(tool) ?? tool;
    return summary ? `- ${name}: ${summary}` : `- ${name}`;
  });
}

export function buildSystemPromptToolingSection(params: {
  includeToolGuidance: boolean;
  toolLines: string[];
  toolSchemaDirectoryPrompt?: string;
  promptSurface: AgentPromptSurfaceKind;
  availableTools: ReadonlySet<string>;
  webSearchUnconfigured?: boolean;
  mcpServerInstructions?: readonly McpServerInstruction[];
}): string[] {
  const {
    includeToolGuidance,
    toolLines,
    toolSchemaDirectoryPrompt,
    promptSurface,
    availableTools,
    mcpServerInstructions = [],
  } = params;
  return [
    ...(includeToolGuidance
      ? [
          "## Tooling",
          "Tools allowed by policy. Call each by its exact name.",
          toolLines.length > 0
            ? toolLines.join("\n")
            : buildOpenClawToolFallbackText({
                surface: promptSurface,
              }),
          ...(toolSchemaDirectoryPrompt
            ? ["", "### Deferred Tool Schemas", toolSchemaDirectoryPrompt]
            : []),
          "A Tools section in AGENTS.md guides usage. It never makes a tool available.",
          ...(mcpServerInstructions.length > 0
            ? [
                "",
                "## MCP Server Instructions",
                "Each MCP server published this guidance for its own tools.",
                ...mcpServerInstructions.flatMap((entry) => [
                  `### ${entry.server}`,
                  entry.instructions,
                ]),
              ]
            : []),
        ]
      : []),
    ...(params.webSearchUnconfigured && !availableTools.has("web_search")
      ? [
          "`web_search` is unavailable until web search is configured: `openclaw configure --section web` or Settings → Ask OpenClaw.",
        ]
      : []),
  ];
}
