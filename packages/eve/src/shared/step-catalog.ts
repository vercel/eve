import type { ToolResultPart } from "ai";

import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { CallResolver, HarnessToolLookup, HarnessToolMap } from "#harness/types.js";
import type { ResolvedChannelDefinition, ResolvedConnectionDefinition } from "#runtime/types.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type { JsonObject } from "#shared/json.js";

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

export interface Route {
  readonly inputSchema: JsonObject;
  target(input: unknown): RouteTarget | RouteMiss;
  explain?(entry: HarnessToolDefinition, issues: readonly RouteIssue[]): readonly RouteIssue[];
}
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
