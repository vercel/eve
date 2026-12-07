import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import type { JsonObject } from "#shared/json.js";
import { resolveApprovalPolicy, type ApprovalPolicy } from "#approval/definition.js";
import {
  resolveAgentApproval,
  withAgentApproval,
  withAgentApprovalOnEntries,
} from "#approval/agent.js";
import { normalizeApprovalStatus } from "#approval/status.js";
import { connectionToolName } from "#connections/ownership.js";
import { dynamicConnectionVersions } from "#definitions/cached-slot.js";
import type { ToolTable } from "#definitions/harness/stack.js";

export interface RouteTarget {
  readonly name: string;
  readonly input: unknown;
  readonly at?: string;
}

export interface RouteMiss {
  readonly issue: string;
  readonly path: string;
}

export type RouteIssue = StandardSchemaV1.Issue;

export interface Route {
  readonly inputSchema: JsonObject;
  target(input: unknown): RouteTarget | RouteMiss;
  explain?(entry: HarnessToolDefinition, issues: readonly RouteIssue[]): readonly RouteIssue[];
}
import type { ContextReader } from "#context/key.js";
import { ToolStubsKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/providers/connection-key.js";
import { isProgramTool, startsTasks } from "#execution/tasks/tool-entry-point.js";
import { runEntryCall } from "#harness/execute-call.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import type {
  CallResolver,
  HarnessSession,
  HarnessToolLookup,
  HarnessToolMap,
  ToolCallLike,
} from "#harness/types.js";
import { CALL_TOOL_NAME, SKILL_ENTRY_NAME } from "#protocol/catalog-tools.js";
import type { ConnectionRegistry } from "#runtime/connections/registry-types.js";
import { compiledBundleOf } from "#runtime/sessions/session-agent-key.js";
import type { ResolvedChannelDefinition, ResolvedConnectionDefinition } from "#runtime/types.js";
import type { ToolExecuteOptions } from "#tools/definition.js";
import { withToolStub } from "#tool-stubs/execute.js";
import { guardSchema, refineJsonSchema } from "#tools/schema-combinators.js";

import { programEntry } from "./program-entry.js";
import { connectionEntry, connectionSignInEntry } from "./connection-entry.js";
import { programOutputNote } from "./signatures.js";
import { createSkillLoader, type CatalogSkill } from "./skills.js";

const ENDS_TURN_TOOL_NOTE =
  "Calling this tool ends your turn once it succeeds, after any other tool calls in the same step finish: do not write a reply, and you will not see those calls' results. If it fails, you will see the error and can continue.";

export interface Callable {
  readonly agentApproval: ApprovalPolicy | undefined;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly entries: HarnessToolMap;
  readonly deferred: HarnessToolMap;
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly skills: ReadonlyMap<string, CatalogSkill>;
  readonly registry: ConnectionRegistry | undefined;
  readonly subagent: boolean;
  get(name: string): HarnessToolDefinition | undefined;
  describe(definition: HarnessToolDefinition): string;
}

export interface StepCatalog extends HarnessToolLookup {
  readonly advertised: HarnessToolMap;
  readonly callable: Callable;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly deferred: HarnessToolMap;
  readonly entries: HarnessToolMap;
  readonly skills: ReadonlyMap<string, CatalogSkill>;
  readonly subagent: boolean;
  describe(definition: HarnessToolDefinition): string;
  narrow(excluded: ReadonlySet<string>): StepCatalog;
  readonly resolve: CallResolver;
}

export interface CatalogInput {
  readonly table: ToolTable;
  readonly ctx: ContextReader;
  readonly endsTurn: boolean;
  readonly session: Pick<HarnessSession, "rootSessionId">;
}

export function callableOf(input: CatalogInput): Callable {
  const { connections, skills } = input.table;
  const bundle = compiledBundleOf(input.ctx);
  const agentApproval = bundle === undefined ? undefined : resolveAgentApproval(bundle);
  const wrapIfStubbed = (definition: HarnessToolDefinition): HarnessToolDefinition =>
    input.ctx.get(ToolStubsKey) === undefined ? definition : withToolStub(definition);
  const rawEntries = new Map(
    [...input.table.entries]
      .filter(
        ([, entry]) => entry.route === undefined && isVisible(entry.definition, input.session),
      )
      .map(([name, entry]): [string, HarnessToolDefinition] => [
        name,
        wrapIfStubbed(entry.definition),
      ]),
  );
  const entries = withAgentApprovalOnEntries(rawEntries, agentApproval);
  if (agentApproval !== undefined) {
    const denyOnly = denyOnlyApproval(agentApproval);
    for (const [name, definition] of rawEntries) {
      if (isProgramTool(definition) && entries.has(name)) {
        entries.set(name, {
          ...definition,
          approval: withAgentApproval(denyOnly, definition.approval),
        });
      }
    }
  }
  const registry = input.ctx.get(ConnectionRegistryKey);
  const versions = dynamicConnectionVersions(input.ctx);
  const hasProgramTool = [...entries.values()].some((definition) => isProgramTool(definition));
  const callable: Callable = {
    agentApproval,
    channels: bundle?.resolvedAgent.channels ?? [],
    connections,
    deferred: new Map([...entries].filter(([, definition]) => definition.deferred === true)),
    describe: (definition) =>
      describeEntry(definition, input.endsTurn, hasProgramTool ? callable : undefined),
    entries,
    get: (name) => {
      const entry =
        entries.get(name) ??
        (registry === undefined
          ? undefined
          : connectionEntryNamed(name, registry, connections, versions, agentApproval));
      return entry === undefined ? undefined : wrapIfStubbed(entry);
    },
    registry,
    skills,
    subagent: input.session.rootSessionId !== undefined,
  };
  return callable;
}

export function buildStepCatalog(input: CatalogInput): StepCatalog {
  const callable = callableOf(input);
  const skillLoader = createSkillLoader(callable.skills);
  const get = (name: string) => (name === SKILL_ENTRY_NAME ? skillLoader : callable.get(name));
  const routes = new Map(
    [...input.table.entries].flatMap(([name, { route }]) =>
      route === undefined ? [] : [[name, route] as const],
    ),
  );
  const advertised: Map<string, HarnessToolDefinition> = new Map();
  const catalog: StepCatalog = {
    advertised,
    callable,
    channels: callable.channels,
    connections: callable.connections,
    deferred: callable.deferred,
    describe: callable.describe,
    entries: callable.entries,
    get,
    narrow: (excluded) => narrowStepCatalog(catalog, excluded),
    resolve: (toolCall) => {
      const route = routes.get(toolCall.toolName);
      if (route === undefined) {
        const definition = advertised.get(toolCall.toolName);
        if (definition === undefined) return undefined;
        return {
          call: toolCall,
          definition:
            input.ctx.get(ToolStubsKey) === undefined ? definition : withToolStub(definition),
        };
      }
      const target = route.target(toolCall.input);
      if ("issue" in target) return undefined;
      const definition = get(target.name);
      return definition === undefined
        ? undefined
        : { call: { ...toolCall, input: target.input, toolName: target.name }, definition };
    },
    skills: callable.skills,
    subagent: callable.subagent,
  };
  for (const [name, entry] of input.table.entries) {
    if (entry.route !== undefined) {
      if (isVisible(entry.definition, input.session))
        advertised.set(name, routeTool(entry.definition, entry.route, catalog));
    } else {
      const definition = callable.entries.get(name);
      if (definition !== undefined && definition.deferred !== true)
        advertised.set(name, definition);
    }
  }
  return catalog;
}

export function narrowStepCatalog(
  catalog: StepCatalog,
  excluded: ReadonlySet<string>,
): StepCatalog {
  if (excluded.size === 0) return catalog;
  const withoutExcluded = (map: HarnessToolMap): HarnessToolMap =>
    new Map([...map].filter(([name]) => !excluded.has(name)));
  const entries = withoutExcluded(catalog.entries);
  const deferred = withoutExcluded(catalog.deferred);
  const advertised = new Map(withoutExcluded(catalog.advertised));
  const callEntry = advertised.get(CALL_TOOL_NAME);
  if (callEntry !== undefined) {
    advertised.set(CALL_TOOL_NAME, {
      ...callEntry,
      inputSchema: guardSchema(callEntry.inputSchema, (value) => {
        if (
          typeof value === "object" &&
          value !== null &&
          typeof (value as { readonly name?: unknown }).name === "string" &&
          excluded.has((value as { readonly name: string }).name)
        ) {
          return failure(
            [],
            `${CALL_TOOL_NAME} reaches no entry named "${(value as { readonly name: string }).name}".`,
          );
        }
        return undefined;
      }),
    });
  }
  const callable: Callable = {
    ...catalog.callable,
    deferred,
    entries,
    get: (name) => (excluded.has(name) ? undefined : catalog.callable.get(name)),
  };
  const get = (name: string) => (excluded.has(name) ? undefined : catalog.get(name));
  const resolve: CallResolver = (toolCall) => {
    if (excluded.has(toolCall.toolName)) return undefined;
    const resolved = catalog.resolve(toolCall);
    if (resolved === undefined || excluded.has(resolved.call.toolName)) return undefined;
    return resolved;
  };
  const narrowed: StepCatalog = {
    ...catalog,
    advertised,
    callable,
    deferred,
    entries,
    get,
    narrow: (more) => narrowStepCatalog(narrowed, more),
    resolve,
  };
  return narrowed;
}

function routeTool(
  shown: HarnessToolDefinition,
  route: Route,
  catalog: StepCatalog,
): HarnessToolDefinition {
  const { name } = shown;
  return {
    ...shown,
    execute: (input: unknown, options: ToolExecuteOptions) =>
      runResolved(catalog, { input, toolName: name }, options),
    inputSchema: refineJsonSchema(route.inputSchema, async (value) => {
      const target = route.target(value);
      if ("issue" in target) return failure([target.path], target.issue);
      const entry = catalog.get(target.name);
      if (entry === undefined)
        return failure([], `${name} reaches no entry named "${target.name}".`);
      const checked = await checkToolCallInput(entry, target.input, "");
      if (checked.kind === "threw") throw checked.error;
      if (checked.kind === "invalid") {
        const at = target.at === undefined ? [] : [target.at];
        return {
          issues: (route.explain?.(entry, checked.issues) ?? checked.issues).map(
            ({ message, path = [] }) => ({ message, path: [...at, ...path] }),
          ),
        };
      }
      return {
        value:
          target.at === undefined
            ? value
            : { ...(value as Record<string, unknown>), [target.at]: checked.value },
      };
    }),
    name,
  };
}

export function sessionOffersTasks(input: {
  readonly ctx: ContextReader;
  readonly session: Pick<HarnessSession, "rootSessionId">;
  readonly tools: readonly HarnessToolDefinition[];
}): boolean {
  return (
    (compiledBundleOf(input.ctx)?.subagentRegistry.dynamicResolvers.length ?? 0) > 0 ||
    input.tools.some(
      (definition) =>
        isVisible(definition, input.session) &&
        (startsTasks(definition) || definition.promotesToTask === true),
    )
  );
}

function runResolved(
  catalog: StepCatalog,
  toolCall: ToolCallLike,
  options: ToolExecuteOptions,
): unknown {
  const resolved = catalog.resolve(toolCall);
  if (resolved === undefined) {
    throw new Error(`A ${toolCall.toolName} call ran without a resolved entry.`);
  }
  return runEntryCall(resolved, options);
}

function describeEntry(
  definition: HarnessToolDefinition,
  endsTurn: boolean,
  programs: Callable | undefined,
): string {
  const note =
    endsTurn && definition.endsTurn === true
      ? ENDS_TURN_TOOL_NOTE
      : programs !== undefined &&
          definition.deferred !== true &&
          "entry" in programEntry(programs, definition.name)
        ? programOutputNote(definition)
        : undefined;
  return note === undefined
    ? definition.description
    : `${definition.description}\n\n${note}`.trimStart();
}

function isVisible(
  definition: HarnessToolDefinition,
  session: Pick<HarnessSession, "rootSessionId">,
): boolean {
  const rootOnly =
    definition.rootOnly === true ||
    definition.availableInSubagents === false ||
    definition.behavior?.availability.includes("root-session") === true;
  return !rootOnly || session.rootSessionId === undefined;
}

function connectionEntryNamed(
  name: string,
  registry: ConnectionRegistry,
  connections: readonly ResolvedConnectionDefinition[],
  versions: ReadonlyMap<string, string>,
  agentApproval: ApprovalPolicy | undefined,
): HarnessToolDefinition | undefined {
  for (const connection of connections) {
    const version = versions.get(connection.connectionName);
    const versioned = (entry: HarnessToolDefinition) =>
      version === undefined ? entry : { ...entry, version };
    if (name === connection.connectionName) {
      return versioned(connectionSignInEntry(registry, connection));
    }
    const prefix = connectionToolName(connection.connectionName, "");
    if (name.length > prefix.length && name.startsWith(prefix)) {
      return versioned(
        connectionEntry(registry, connection, name.slice(prefix.length), agentApproval),
      );
    }
  }
  return undefined;
}

function denyOnlyApproval(policy: ApprovalPolicy): ApprovalPolicy {
  return async (ctx) => {
    const status = normalizeApprovalStatus(await resolveApprovalPolicy(policy)(ctx));
    const type = typeof status === "object" ? status.type : status;
    return type === "denied" ? status : "approved";
  };
}

function failure(path: readonly string[], message: string): StandardSchemaV1.FailureResult {
  return { issues: [{ message, path: [...path] }] };
}
