import type { ToolResultPart } from "ai";

import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { ContextReader } from "#context/key.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { CallResolver, HarnessToolLookup, HarnessToolMap } from "#harness/types.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";

export const CATALOG_BOUND_TOOL: unique symbol = /*#__PURE__*/ Symbol.for("eve:catalog-bound-tool");
export const TOOL_WHEN: unique symbol = /*#__PURE__*/ Symbol.for("eve:tool-when");
const directoryCatalogs = /*#__PURE__*/ new WeakMap<ToolDirectory, StepCatalog>();

export function registerDirectoryCatalog(directory: ToolDirectory, catalog: StepCatalog): void {
  directoryCatalogs.set(directory, catalog);
}

export function stepCatalogOfDirectory(
  directory: ToolDirectory | undefined,
): StepCatalog | undefined {
  return directory === undefined ? undefined : directoryCatalogs.get(directory);
}

export interface CatalogChannel {
  readonly name: string;
  readonly definition?: unknown;
}

export interface CatalogSkill {
  readonly deferred: boolean;
  readonly description: string;
  readonly markdown: string;
  readonly name: string;
  readonly path?: string;
  readonly source?: string;
  readonly provenance?: SkillLoadProvenance;
}

export interface SkillLoadProvenance {
  readonly scope: string;
  readonly identity: string;
  readonly revision: string;
}

export type SkillLoadResultPart = ToolResultPart & {
  readonly skillLoad?: SkillLoadProvenance;
};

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

export interface RouteContext {
  readonly catalog: StepCatalog;
  readonly callable: Callable;
  readonly advertisedNames: ReadonlySet<string>;
}

export interface Route {
  readonly inputSchema: JsonObject;
  readonly prewarmTargetField?: string;
  target(input: unknown, ctx: RouteContext): RouteTarget | RouteMiss;
  explain?(
    entry: HarnessToolDefinition,
    issues: readonly RouteIssue[],
    ctx: RouteContext,
  ): readonly RouteIssue[];
  build?(
    shown: HarnessToolDefinition,
    route: Route,
    catalog: StepCatalog,
    ctx: RouteContext,
  ): HarnessToolDefinition;
}

export interface RouteToolConfig {
  readonly description: string;
  readonly frameworkTool?: boolean;
  readonly inputSchema: JsonObject;
  readonly route: Route;
}

export interface Callable {
  readonly agentApproval: ApprovalPolicy | undefined;
  readonly entries: HarnessToolMap;
  readonly deferred: HarnessToolMap;
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly skills: ReadonlyMap<string, CatalogSkill>;
  readonly registry: ConnectionRegistry | undefined;
  readonly subagent: boolean;
  get(name: string, excluded?: ReadonlySet<string>): HarnessToolDefinition | undefined;
  describe(definition: HarnessToolDefinition): string;
}

export interface StepCatalog extends HarnessToolLookup {
  readonly advertised: HarnessToolMap;
  readonly callable: Callable;
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly ctx?: ContextReader;
  readonly deferred: HarnessToolMap;
  readonly directory: ToolDirectory;
  readonly entries: HarnessToolMap;
  readonly excluded?: ReadonlySet<string>;
  readonly routes?: ReadonlyMap<string, Route>;
  readonly skills: ReadonlyMap<string, CatalogSkill>;
  readonly sources?: ReadonlyMap<string, string>;
  readonly subagent: boolean;
  describe(definition: HarnessToolDefinition): string;
  narrow(excluded: ReadonlySet<string>): StepCatalog;
  readonly resolve: CallResolver;
}
