import { isAgentTool } from "#execution/tasks/tool-entry-point.js";
import type { Announcement } from "#harness/announcements.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { SUBSCRIBE_TOOL } from "#runtime/subscriptions/tools.js";

import { compareCodeUnits } from "./rank.js";
import { subscriptionSources } from "./subscription-tools.js";
import type { Callable } from "./step-catalog.js";

type Listed = Pick<
  Callable,
  "channels" | "connections" | "deferred" | "entries" | "skills" | "subagent"
>;

const ANNOUNCEMENT_KEY = "catalog";
const MAX_LISTED_NAMESPACES = 20;
const MAX_LISTED_CONNECTIONS = 20;
const MAX_LISTED_SUBSCRIPTIONS = 20;

type Kind = "tools" | "agents" | "skills";

interface ListedConnection {
  readonly description: string;
  readonly name: string;
}

interface Capped<T> {
  readonly items: readonly T[];
  readonly more: boolean;
}

interface CatalogListing {
  readonly connections: Capped<ListedConnection>;
  readonly hasUnnamespacedEntries?: true;
  readonly kinds: readonly Kind[];
  readonly namespaces: Capped<string>;
  readonly subscriptions?: Capped<string>;
}

export function catalogAnnouncements(catalog: Listed): Readonly<Record<string, Announcement>> {
  const current = listCatalog(catalog);
  const reachable = reachableNames(catalog);
  const programTool = programToolName(catalog);
  return {
    [ANNOUNCEMENT_KEY]: {
      initial: EMPTY_LISTING,
      value: JSON.stringify(current),
      render: (previous) =>
        renderCatalogAnnouncement(parseListing(previous), current, reachable, programTool),
    },
  };
}

function programToolName(catalog: Listed): string | undefined {
  const names = [...catalog.entries.entries()]
    .filter(([, definition]) => definition.workflowProgram?.tools === true)
    .map(([name]) => name)
    .sort(compareCodeUnits);
  return names[0];
}

function listCatalog(catalog: Listed): CatalogListing {
  const deferred = [...catalog.deferred.values()];
  const kinds: Kind[] = [];
  if (deferred.some((definition) => !isAgentTool(definition))) kinds.push("tools");
  if (deferred.some(isAgentTool)) kinds.push("agents");
  if ([...catalog.skills.values()].some(({ deferred }) => deferred)) {
    kinds.push("skills");
  }
  const namespaces = capped(
    [...namespaceCounts(catalog)]
      .sort(([a, aCount], [b, bCount]) => bCount - aCount || compareCodeUnits(a, b))
      .map(([namespace]) => namespace),
    MAX_LISTED_NAMESPACES,
  );
  const connections = catalog.connections
    .map(({ connectionName, description }) => ({ description, name: connectionName }))
    .sort((a, b) => compareCodeUnits(a.name, b.name));
  const sources = subscriptionSources(catalog);
  const subscribable = [
    ...sources.channels.map(({ channelName }) => channelName),
    ...sources.connections.map(({ connectionName }) => connectionName),
  ].sort(compareCodeUnits);
  return {
    connections: capped(connections, MAX_LISTED_CONNECTIONS),
    hasUnnamespacedEntries: deferredNames(catalog).some((name) => namespaceOf(name) === "")
      ? true
      : undefined,
    kinds,
    namespaces: { ...namespaces, items: [...namespaces.items].sort(compareCodeUnits) },
    subscriptions:
      subscribable.length > 0 ? capped(subscribable, MAX_LISTED_SUBSCRIPTIONS) : undefined,
  };
}

const EMPTY_LISTING = JSON.stringify(
  listCatalog({
    channels: [],
    connections: [],
    deferred: new Map(),
    entries: new Map(),
    skills: new Map(),
    subagent: false,
  }),
);

function namespaceCounts(catalog: Listed): ReadonlyMap<string, number> {
  const connections = new Set(catalog.connections.map(({ connectionName }) => connectionName));
  const counts = new Map<string, number>();
  for (const name of deferredNames(catalog)) {
    const namespace = namespaceOf(name);
    if (namespace !== "" && !connections.has(namespace)) {
      counts.set(namespace, (counts.get(namespace) ?? 0) + 1);
    }
  }
  return counts;
}

function reachableNames(catalog: Listed): ReadonlySet<string> {
  return new Set([
    ...[...catalog.entries.keys(), ...catalog.skills.keys()].map(namespaceOf),
    ...catalog.connections.map(({ connectionName }) => connectionName),
  ]);
}

function namespaceOf(name: string): string {
  return name.slice(0, Math.max(0, name.indexOf("__")));
}

function deferredNames(catalog: Listed): readonly string[] {
  return [
    ...[...catalog.deferred.values()].map(({ name }) => name),
    ...[...catalog.skills.values()].filter(({ deferred }) => deferred).map(({ name }) => name),
  ];
}

function capped<T>(items: readonly T[], max: number): Capped<T> {
  return { items: items.slice(0, max), more: items.length > max };
}

function renderCatalogAnnouncement(
  previous: CatalogListing | undefined,
  current: CatalogListing,
  reachable: ReadonlySet<string>,
  programTool: string | undefined,
): string {
  if (isEmpty(current)) {
    return `The catalog changed. It is empty now: ${SEARCH_TOOL_NAME} finds nothing.`;
  }
  if (previous === undefined || isEmpty(previous)) return renderListing(current, programTool);
  const gone = [
    ...previous.namespaces.items,
    ...previous.connections.items.map(({ name }) => name),
  ].filter((name) => !reachable.has(name));
  return [
    "The catalog changed.",
    renderListing(current, programTool),
    ...(gone.length > 0 ? [`No longer available: ${gone.join(", ")}`] : []),
  ].join("\n");
}

function renderListing(
  { connections, hasUnnamespacedEntries, kinds, namespaces, subscriptions }: CatalogListing,
  programTool: string | undefined,
): string {
  const subscribable =
    subscriptions === undefined || subscriptions.items.length === 0
      ? []
      : [
          `Subscribable sources: ${[...subscriptions.items, ...(subscriptions.more ? ["and more"] : [])].join(", ")}. Find their events with ${SEARCH_TOOL_NAME} ("subscriptions__<source>__") before calling ${SUBSCRIBE_TOOL}.`,
        ];
  if (kinds.length === 0 && connections.items.length === 0) return subscribable.join("\n");
  const subject =
    kinds.length === 0 ? "Your connections have more tools" : `You have more ${joinWords(kinds)}`;
  const several =
    programTool !== undefined
      ? `, or call several in code mode with ${programTool} as \`tools.<name>(input)\``
      : "";
  const call = !kinds.includes("skills")
    ? `Call them with ${CALL_TOOL_NAME}({ name, input })${several}.`
    : kinds.length === 1 && connections.items.length === 0
      ? `Load them with ${SKILL_TOOL_NAME}({ name }).`
      : `Call tools with ${CALL_TOOL_NAME}({ name, input })${several}${programTool !== undefined ? "," : ""} and load skills with ${SKILL_TOOL_NAME}({ name }).`;
  const search = ` Before saying you have no tool for a task, look for one with ${SEARCH_TOOL_NAME}, which searches your own catalog, not the web.`;
  const lines = [`${subject} than are loaded here.${search} ${call}`];
  if (namespaces.items.length > 0) {
    const listed = [...namespaces.items, ...(namespaces.more ? ["and more"] : [])];
    lines.push(
      `Namespaces, whose entries are named <namespace>__<name>; search one with "<namespace>__": ${listed.join(", ")}`,
    );
  }
  if (hasUnnamespacedEntries) {
    lines.push(
      "Some entries have no namespace; search with words describing the capability you need.",
    );
  }
  if (connections.items.length > 0) {
    lines.push(
      'Connections, whose tools are named <connection>__<tool>; search one connection\'s tools with "<connection>__":',
      ...connections.items.map(formatConnection),
      ...(connections.more ? ["- and more"] : []),
    );
  }
  return [...lines, ...subscribable].join("\n");
}

function joinWords(words: readonly string[]): string {
  return words.length <= 2
    ? words.join(" and ")
    : `${words.slice(0, -1).join(", ")}, and ${words.at(-1)}`;
}

function formatConnection(entry: ListedConnection): string {
  return entry.description.length === 0
    ? `- ${entry.name}`
    : `- ${entry.name}: ${entry.description}`;
}

function isEmpty(listing: CatalogListing): boolean {
  return (
    listing.kinds.length === 0 &&
    listing.connections.items.length === 0 &&
    (listing.subscriptions?.items ?? []).length === 0
  );
}

function parseListing(value: string | undefined): CatalogListing | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as CatalogListing;
  } catch {
    return undefined;
  }
}
