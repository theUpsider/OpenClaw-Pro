import { expect, it } from "vitest";
import {
  commandPaletteCatalogReads,
  type CommandPaletteItem,
  filterCommandPaletteItems,
  getStaticCommandPaletteCatalogItems,
  mergeCommandPaletteItems,
} from "./command-palette-catalog-search.ts";

it("excludes picker-hidden agents from palette agent results", async () => {
  const reads = commandPaletteCatalogReads({
    client: {} as never,
    agentId: "main",
    methodAvailable: () => true,
    agents: async () => ({
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [
        { id: "main", name: "Main" },
        { id: "worker", name: "Hidden worker", pickerHidden: true },
        { id: "system", name: "System", kind: "system" },
      ],
    }),
  });
  const items = await reads.agents();
  expect(items.map((item) => item.agentId)).toEqual(["main", "system"]);
  const hiddenSearch = filterCommandPaletteItems({
    query: "worker",
    includeSlashCommands: true,
    catalogItems: items,
    desktopAvailable: false,
    custodianAvailable: false,
  });
  expect(mergeCommandPaletteItems(hiddenSearch, []).map((item) => item.id)).not.toContain(
    "agent-worker",
  );
});

it("excludes viewer-hidden teams and workers from palette agent results", async () => {
  const reads = commandPaletteCatalogReads({
    client: {} as never,
    agentId: "main",
    methodAvailable: () => true,
    viewerVisibility: {
      hiddenTeamIds: ["haus", "entwicklung"],
      hiddenAgentIds: ["loose", "hidden-worker"],
    },
    agents: async () => ({
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      teams: [
        { id: "haus", label: "Haus", order: 0 },
        { id: "entwicklung", label: "Entwicklung", order: 1, parent: "haus" },
      ],
      agents: [
        { id: "main", name: "Main", team: "haus" },
        { id: "scout", name: "Scout", team: "entwicklung" },
        { id: "loose", name: "Loose" },
        { id: "hidden-worker", name: "Hidden worker", team: "haus", pickerHidden: true },
        { id: "outside", name: "Outside" },
      ],
    }),
  });
  const items = await reads.agents();
  expect(items.map((item) => item.agentId)).toEqual(["outside"]);
});

function expectItem(items: CommandPaletteItem[], expected: Partial<CommandPaletteItem>) {
  expect(items).toContainEqual(expect.objectContaining(expected));
}

it("opens meeting transcripts from search without querying agent chat history", () => {
  const commands = filterCommandPaletteItems({
    query: "meeting",
    includeSlashCommands: false,
    catalogItems: [],
    desktopAvailable: false,
    custodianAvailable: false,
  });
  const items = mergeCommandPaletteItems(commands, []);
  expectItem(items, { label: "Meetings", action: "nav:meetings" });
});
it("exposes app cards and permission-filtered settings sections without RPCs", () => {
  const regular = getStaticCommandPaletteCatalogItems(false);
  const admin = getStaticCommandPaletteCatalogItems(true);

  expectItem(regular, { category: "apps", label: "iPhone" });
  expectItem(regular, { category: "settings", action: "nav:profile" });
  expect(regular.some((item) => item.action === "nav:security")).toBe(false);
  expect(admin.some((item) => item.action === "nav:security")).toBe(true);
  expect(regular.some((item) => item.label === "Meeting capture")).toBe(false);
  expectItem(admin, {
    label: "Meeting capture",
    action: "nav:communications",
    search: "?section=transcripts",
  });
});

it("lists named commands, sessions, archived sessions, loose matches, then message hits", () => {
  const session = (label: string, category: CommandPaletteItem["category"]) => ({
    id: `session-${label}`,
    label,
    icon: "messageSquare" as const,
    category,
    action: `session:${label}`,
    session: { key: label, kind: "direct" as const, updatedAt: 1 },
  });
  const setting = (label: string, description?: string): CommandPaletteItem => ({
    id: `settings-${label}`,
    label,
    icon: "settings",
    category: "settings",
    action: "nav:appearance",
    description,
  });
  const commands = filterCommandPaletteItems({
    query: "voice",
    includeSlashCommands: false,
    catalogItems: [
      setting("Talk", "Wake word and voice replies"),
      setting("Talk voice"),
      setting("Voice"),
    ],
    desktopAvailable: false,
    custodianAvailable: false,
  });
  const items = mergeCommandPaletteItems(commands, [
    session("Fix voice notes", "chats"),
    session("Voice", "chats"),
    session("Old voice notes", "archived"),
    session("message hit", "messages"),
  ]);
  expect(items.map((item) => `${item.category}:${item.label}`)).toEqual([
    "settings:Voice",
    "settings:Talk voice",
    "chats:Fix voice notes",
    "chats:Voice",
    "archived:Old voice notes",
    "more:Talk",
    "messages:message hit",
  ]);
});

it("keeps a named setting before the catalog cap excludes loose matches", () => {
  const catalogItems: CommandPaletteItem[] = Array.from({ length: 10 }, (_, index) => ({
    id: `loose-${index}`,
    label: `A setting ${index}`,
    description: "voice",
    icon: "settings",
    category: "settings",
    action: "nav:appearance",
  }));
  catalogItems.push({
    id: "named",
    label: "Talk voice",
    icon: "settings",
    category: "settings",
    action: "nav:appearance",
  });
  const commands = filterCommandPaletteItems({
    query: "voice",
    includeSlashCommands: false,
    catalogItems,
    desktopAvailable: false,
    custodianAvailable: false,
  });
  const items = mergeCommandPaletteItems(commands, []);
  expect(items[0]?.id).toBe("named");
  expect(items.filter((item) => catalogItems.some(({ id }) => id === item.id))).toHaveLength(10);
});
