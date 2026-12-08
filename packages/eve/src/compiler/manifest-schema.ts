import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import { z } from "#compiled/zod/index.js";
import {
  COMPILED_AGENT_MANIFEST_KIND,
  COMPILED_AGENT_MANIFEST_VERSION,
  type CompiledAgentBuildDefinition,
  type CompiledAgentCompactionDefinition,
  type CompiledAgentDefinition,
  type CompiledInstructionsDefinition,
  type CompiledRuntimeModelReference,
  type CompiledSkillDefinition,
  type CompiledSubagentNode,
} from "#compiler/manifest.js";
import type {
  AgentModuleBacking,
  AgentSourceComposition,
  AgentSourceDescriptor,
  AgentSourceOwner,
  CompiledModuleBinding,
} from "#compiler/source-graph.js";
import { discoverDiagnosticsSummarySchema } from "#discover/diagnostics.js";
import {
  AGENT_WORKFLOW_RETENTION_VALUES,
  ANTHROPIC_PROMPT_CACHE_TTLS,
  type ModelRouting,
} from "#shared/agent-definition.js";
import { mountIdSchema } from "#shared/extension-mount.js";
import { jsonObjectSchema } from "#shared/json-schemas.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import type { VercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import { WEB_SEARCH_FALLBACK_PROVIDERS, WEB_SEARCH_PROVIDERS } from "#shared/web-search.js";
import type { CompiledToolBehavior } from "#tools/behavior.js";

const moduleSourceRefFields = {
  exportName: z.string().optional(),
  logicalPath: z.string(),
  sourceId: z.string(),
  sourceKind: z.literal("module"),
};

export const agentSourceOwnerSchema: z.ZodType<AgentSourceOwner> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("application") }).strict(),
  z.object({ feature: z.string().min(1), kind: z.literal("framework") }).strict(),
  z
    .object({
      kind: z.literal("extension"),
      mountId: mountIdSchema,
      namespace: z.string().min(1),
      packageName: z.string().min(1),
    })
    .strict(),
]);

export const moduleSourceRefSchema: z.ZodType<ModuleSourceRef> = z
  .object(moduleSourceRefFields)
  .strict();

export const filesystemModuleBackingSchema = z
  .object({
    extensionScope: z.object({ namespace: z.string(), sourceRoot: z.string() }).strict().optional(),
    externalDependencies: z.array(z.string()).readonly(),
    kind: z.literal("filesystem"),
    mountId: z.string().optional(),
    sourcePath: z.string(),
  })
  .strict();

export const programmaticModuleBackingSchema = z
  .object({
    kind: z.literal("programmatic"),
    moduleId: z.string(),
    mountId: z.string().optional(),
    registryId: z.string(),
    revision: z.string(),
    semanticRevision: z.string().optional(),
  })
  .strict();

export const resourceSourceBackingSchema = z
  .object({ kind: z.literal("resource"), sourcePath: z.string() })
  .strict();

export const agentModuleBackingSchema: z.ZodType<AgentModuleBacking> = z.discriminatedUnion(
  "kind",
  [filesystemModuleBackingSchema, programmaticModuleBackingSchema],
);

export const compiledModuleBindingSchema: z.ZodType<CompiledModuleBinding> = z
  .object({
    backing: agentModuleBackingSchema,
    logicalPath: z.string(),
    owner: agentSourceOwnerSchema,
    usage: z.object({ compile: z.boolean(), runtimeEntry: z.boolean() }).strict(),
  })
  .strict();

export const agentSourceDescriptorSchema: z.ZodType<AgentSourceDescriptor> = z
  .object({
    backing: z.discriminatedUnion("kind", [
      filesystemModuleBackingSchema,
      programmaticModuleBackingSchema,
      resourceSourceBackingSchema,
    ]),
    form: z.enum(["derived", "direct"]),
    layer: z.enum(["framework-default", "extension-package", "extension-override", "application"]),
    logicalPath: z.string(),
    owner: agentSourceOwnerSchema,
    sourceId: z.string(),
  })
  .strict();

export const agentSourceCompositionSchema: z.ZodType<AgentSourceComposition> = z
  .object({
    entries: z
      .array(
        z.discriminatedUnion("kind", [
          z
            .object({
              kind: z.literal("shadowed"),
              source: agentSourceDescriptorSchema,
              winnerSourceId: z.string(),
            })
            .strict(),
          z.object({ kind: z.literal("disabled"), source: agentSourceDescriptorSchema }).strict(),
        ]),
      )
      .readonly(),
  })
  .strict();

export const compiledDynamicModelDefinitionSchema = moduleSourceRefSchema;

export const channelMethodSchema = z.enum([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "WEBSOCKET",
]);

export const compiledChannelCorsSchema: z.ZodType<NormalizedChannelCorsOptions> = z
  .object({
    allowHeaders: z.union([z.literal("*"), z.array(z.string())]).optional(),
    credentials: z.boolean().optional(),
    exposeHeaders: z.union([z.literal("*"), z.array(z.string())]).optional(),
    maxAge: z.union([z.string(), z.literal(false)]).optional(),
    methods: z.union([z.literal("*"), z.array(z.string())]).optional(),
    origin: z.union([z.literal("*"), z.literal("null"), z.array(z.string())]).optional(),
    preflight: z
      .object({ statusCode: z.number().int().min(100).max(599).optional() })
      .strict()
      .optional(),
  })
  .strict();

export const compiledVercelConnectMetadataSchema = z
  .object({
    connector: z.string(),
    requirement: z
      .object({
        method: z.string().optional(),
        reference: z.string(),
        service: z.string(),
        subjectTypes: z.array(z.enum(["app", "user"])).readonly(),
      })
      .strict()
      .optional(),
  })
  .strict() satisfies z.ZodType<VercelConnectMetadata>;

export const compiledChannelDefinitionSchema = z
  .object({
    ...moduleSourceRefFields,
    adapterKind: z.string().optional(),
    cors: compiledChannelCorsSchema.optional(),
    kind: z.literal("channel"),
    manifest: jsonObjectSchema.optional(),
    method: channelMethodSchema,
    name: z.string(),
    urlPath: z.string(),
    vercelConnect: compiledVercelConnectMetadataSchema.optional(),
  })
  .strict();

export const compiledChannelPreflightDefinitionSchema = z
  .object({
    cors: compiledChannelCorsSchema,
    method: z.literal("OPTIONS"),
    sourceIds: z.array(z.string()).readonly(),
    urlPath: z.string(),
  })
  .strict();

export const compiledShadowedChannelRouteSchema = z
  .object({
    method: channelMethodSchema,
    source: agentSourceDescriptorSchema,
    urlPath: z.string(),
    winnerSourceId: z.string(),
  })
  .strict();

export const compiledChannelRoutePlanSchema = z
  .object({
    effective: z.array(compiledChannelDefinitionSchema).readonly(),
    preflight: z.array(compiledChannelPreflightDefinitionSchema).readonly(),
    shadowed: z.array(compiledShadowedChannelRouteSchema).readonly(),
  })
  .strict();

export const modelRoutingSchema = z.union([
  z
    .object({ byok: z.string().optional(), kind: z.literal("gateway"), target: z.string() })
    .strict(),
  z.object({ kind: z.literal("external"), provider: z.string() }).strict(),
]) satisfies z.ZodType<ModelRouting>;

export const compiledRuntimeModelReferenceSchema: z.ZodType<CompiledRuntimeModelReference> = z
  .object({
    contextWindowTokens: z.number().int().positive().optional(),
    id: z.string(),
    maxOutputTokens: z.number().int().positive().optional(),
    promptCache: z
      .object({
        anthropic: z
          .object({ ttl: z.literal(ANTHROPIC_PROMPT_CACHE_TTLS).optional() })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    providerOptions: z.record(z.string(), jsonObjectSchema).optional(),
    routing: modelRoutingSchema,
    source: moduleSourceRefSchema.optional(),
    sourceField: z.literal("compaction.model").optional(),
  })
  .strict();

export const compiledAgentBuildDefinitionSchema: z.ZodType<CompiledAgentBuildDefinition> = z
  .object({ externalDependencies: z.array(z.string()).optional() })
  .strict();

export const compiledAgentWorkflowWorldDefinitionSchema = z.string();

export const compiledAgentWorkflowDefinitionSchema = z
  .object({
    modelCallsPerStep: z.number().int().positive().optional(),
    retention: z.literal(AGENT_WORKFLOW_RETENTION_VALUES).optional(),
    world: compiledAgentWorkflowWorldDefinitionSchema.optional(),
  })
  .strict();

export const compiledAgentCompactionDefinitionSchema: z.ZodType<CompiledAgentCompactionDefinition> =
  z
    .object({
      model: compiledRuntimeModelReferenceSchema.optional(),
      thresholdPercent: z.number().finite().min(0).max(1).optional(),
    })
    .strict();

export const sessionTimeoutSchema = z.union([z.number().int().positive(), z.literal(false)]);

export const compiledAgentLimitsDefinitionSchema = z
  .object({
    sessionTimeoutMs: sessionTimeoutSchema.optional(),
    sessionUsage: z.boolean().optional(),
  })
  .strict();

export const compiledAgentConfigBaseFields = {
  approval: z.boolean().optional(),
  build: compiledAgentBuildDefinitionSchema.optional(),
  compaction: compiledAgentCompactionDefinitionSchema.optional(),
  defaultTools: z.boolean().optional(),
  description: z.string().optional(),
  experimental: z
    .object({
      compaction: z.literal(true).optional(),
      workflow: compiledAgentWorkflowDefinitionSchema.optional(),
    })
    .strict()
    .optional(),
  limits: compiledAgentLimitsDefinitionSchema.optional(),
  name: z.string(),
  reasoning: z
    .enum(["provider-default", "none", "minimal", "low", "medium", "high", "xhigh"])
    .optional(),
  source: moduleSourceRefSchema,
  tool: z.union([z.boolean(), z.literal("deferred")]).optional(),
};

export const compiledAgentConfigSchema: z.ZodType<CompiledAgentDefinition> = z.union([
  z
    .object({ ...compiledAgentConfigBaseFields, model: compiledRuntimeModelReferenceSchema })
    .strict(),
  z
    .object({
      ...compiledAgentConfigBaseFields,
      dynamicModel: compiledDynamicModelDefinitionSchema,
    })
    .strict(),
]);

export const compiledInstructionsBaseFields = {
  content: z.string(),
  logicalPath: z.string(),
  name: z.string(),
  role: z.enum(["system", "user"]),
  sourceId: z.string(),
};

export const compiledInstructionsSchema: z.ZodType<CompiledInstructionsDefinition> =
  z.discriminatedUnion("sourceKind", [
    z
      .object({
        ...compiledInstructionsBaseFields,
        owner: agentSourceOwnerSchema,
        sourceKind: z.literal("markdown"),
      })
      .strict(),
    z.object({ ...compiledInstructionsBaseFields, sourceKind: z.literal("module") }).strict(),
  ]);

export const compiledSkillBaseFields = {
  content: z.string(),
  deferred: z.boolean().optional(),
  description: z.string(),
  license: z.string().optional(),
  logicalPath: z.string(),
  metadata: z.record(z.string(), z.string()).optional(),
  name: z.string(),
  sourceId: z.string(),
};

export const compiledSkillSourceSchema: z.ZodType<CompiledSkillDefinition> = z.discriminatedUnion(
  "sourceKind",
  [
    z
      .object({
        ...compiledSkillBaseFields,
        owner: agentSourceOwnerSchema,
        sourceKind: z.literal("markdown"),
      })
      .strict(),
    z
      .object({
        ...compiledSkillBaseFields,
        exportName: z.string().optional(),
        sourceKind: z.literal("module"),
      })
      .strict(),
    z
      .object({
        ...compiledSkillBaseFields,
        assetsPath: z.string().optional(),
        owner: agentSourceOwnerSchema,
        referencesPath: z.string().optional(),
        rootPath: z.string(),
        scriptsPath: z.string().optional(),
        skillFilePath: z.string(),
        skillId: z.string(),
        sourceKind: z.literal("skill-package"),
      })
      .strict(),
  ],
);

export const compiledScheduleBaseFields = {
  cron: z.string(),
  hasRun: z.boolean(),
  logicalPath: z.string(),
  markdown: z.string().optional(),
  name: z.string(),
  sourceId: z.string(),
  timezone: z.string().optional(),
};

export const compiledScheduleDefinitionSchema = z.discriminatedUnion("sourceKind", [
  z
    .object({
      ...compiledScheduleBaseFields,
      owner: agentSourceOwnerSchema,
      sourceKind: z.literal("markdown"),
    })
    .strict(),
  z.object({ ...compiledScheduleBaseFields, sourceKind: z.literal("module") }).strict(),
]);

export const compiledScheduleCollectionDefinitionSchema = z
  .object({
    application: z.string(),
    description: z.string().optional(),
    logicalPath: z.string(),
    name: z.string(),
    namedScope: z.object({ definition: z.string(), name: z.string() }).strict().optional(),
    providerKind: z.string(),
    sourceId: z.string(),
    sourceKind: z.literal("module"),
    tools: z.union([z.boolean(), z.literal("deferred")]).optional(),
  })
  .strict();

export const compiledSandboxDefinitionSchema = z
  .object({
    ...moduleSourceRefFields,
    environmentExportName: z.string().optional(),
    inheritsParent: z.boolean().optional(),
    providerName: z.string().optional(),
    revisionHash: z.string(),
  })
  .strict();

export const compiledSandboxWorkspaceSchema = z
  .object({
    logicalPath: z.string(),
    rootEntries: z.array(z.string()).readonly(),
    sourceId: z.string(),
    sourcePath: z.string(),
  })
  .strict();

export const compiledWorkspaceResourceRootSchema = z
  .object({
    contentHash: z.string().optional(),
    logicalPath: z.string(),
    rootEntries: z.array(z.string()).readonly(),
  })
  .strict();

export const compiledConnectionDefinitionSchema = z
  .object({
    ...moduleSourceRefFields,
    connectionName: z.string(),
    description: z.string(),
    experimental_events: z.literal(true).optional(),
    experimental_webhooks: z
      .object({
        hasSubscriptions: z.literal(true).optional(),
        methods: z.array(z.enum(["POST", "GET"])).min(1),
        trigger: z.literal("connect").optional(),
      })
      .strict()
      .optional(),
    protocol: z.enum(["mcp", "openapi"]).default("mcp"),
    url: z.string(),
    vercelConnect: compiledVercelConnectMetadataSchema.optional(),
  })
  .strict();

export const compiledToolBehaviorSchema: z.ZodType<CompiledToolBehavior> = z
  .object({
    availability: z.array(z.literal("root-session")).readonly(),
    handling: z
      .discriminatedUnion("kind", [
        z.object({ action: z.literal("self-agent"), kind: z.literal("dispatch") }).strict(),
        z
          .object({
            fallback: z.enum(WEB_SEARCH_FALLBACK_PROVIDERS).optional(),
            kind: z.literal("provider-tool"),
            provider: z.enum(WEB_SEARCH_PROVIDERS),
          })
          .strict(),
        z
          .object({
            entryPoint: z.enum(["execute", "task", "serve"]),
            kind: z.literal("workflow-tool"),
            workflowId: z.string(),
          })
          .strict(),
      ])
      .optional(),
    shape: z
      .object({ suspend: z.enum(["none", "workflow"]) })
      .strict()
      .optional(),
  })
  .strict();

export const compiledToolDefinitionSchema = z
  .object({
    ...moduleSourceRefFields,
    availableInSubagents: z.boolean().optional(),
    behavior: compiledToolBehaviorSchema.optional(),
    deferred: z.boolean().optional(),
    description: z.string(),
    hasExecute: z.boolean(),
    hasModelOutputProjection: z.boolean(),
    inputSchema: jsonObjectSchema.nullable(),
    modelInputSchema: jsonObjectSchema.optional(),
    name: z.string(),
    outputSchema: jsonObjectSchema.optional(),
    requiresApproval: z.boolean(),
    workflowProgram: z
      .object({ maxSubagents: z.number().int().positive(), tools: z.literal(true).optional() })
      .strict()
      .optional(),
  })
  .strict();

export const compiledDefinitionSchema = z
  .object({
    ...moduleSourceRefFields,
    description: z.string().optional(),
    eventNames: z.array(z.string()).readonly().optional(),
    extensionNamespace: z.string().optional(),
    kind: z.enum(["connection", "hook", "instructions", "memory", "skill", "tool"]),
    slug: z.string(),
  })
  .strict();

export const compiledExtensionMountSchema = z
  .object({
    externalDependencies: z.array(z.string()).readonly(),
    mountId: mountIdSchema,
    mountLogicalPath: z.string(),
    mountSourceId: z.string(),
    mountSourcePath: z.string(),
    namespace: z.string(),
    packageName: z.string(),
    programmaticImport: z
      .object({ config: jsonObjectSchema, entryPath: z.string(), specifier: z.string() })
      .strict()
      .optional(),
    sourceRoot: z.string(),
    specifier: z.string(),
  })
  .strict();

export const compiledSubagentNodeBaseFields = {
  ...moduleSourceRefFields,
  backing: resourceSourceBackingSchema,
  entryPath: z.string(),
  name: z.string(),
  nodeId: z.string(),
  owner: agentSourceOwnerSchema,
  parentNodeId: z.string(),
  rootPath: z.string(),
};

export const compiledRemoteAgentNodeSchema = z
  .object({
    ...compiledSubagentNodeBaseFields,
    binding: compiledModuleBindingSchema,
    description: z.string(),
    path: z.string(),
    tool: z.union([z.boolean(), z.literal("deferred")]).optional(),
    url: z.string().optional(),
  })
  .strict();

export const compiledAgentResourceFields = {
  agentRoot: z.string(),
  appRoot: z.string(),
  bindings: z.record(z.string(), compiledModuleBindingSchema),
  channelRoutes: compiledChannelRoutePlanSchema,
  connections: z.array(compiledConnectionDefinitionSchema),
  definitions: z.array(compiledDefinitionSchema),
  diagnosticsSummary: discoverDiagnosticsSummarySchema,
  extensionMounts: z.array(compiledExtensionMountSchema).default([]),
  instructions: z.array(compiledInstructionsSchema).readonly().default([]),
  remoteAgents: z.array(compiledRemoteAgentNodeSchema),
  sandbox: compiledSandboxDefinitionSchema,
  sandboxWorkspaces: z.array(compiledSandboxWorkspaceSchema),
  scheduleCollections: z.array(compiledScheduleCollectionDefinitionSchema).default([]),
  schedules: z.array(compiledScheduleDefinitionSchema),
  skills: z.array(compiledSkillSourceSchema).readonly(),
  sourceComposition: agentSourceCompositionSchema,
  tools: z.array(compiledToolDefinitionSchema),
  workspaceResourceRoot: compiledWorkspaceResourceRootSchema,
};

export const compiledAgentResourcesSchema = z.object(compiledAgentResourceFields).strict();

export const compiledAgentNodeManifestSchema = z
  .object({ ...compiledAgentResourceFields, config: compiledAgentConfigSchema })
  .strict();

export const compiledDynamicSubagentDefinitionSchema = moduleSourceRefSchema;

export const compiledSubagentNodeSchema: z.ZodType<CompiledSubagentNode> = z.union([
  z
    .object({
      ...compiledSubagentNodeBaseFields,
      agent: compiledAgentNodeManifestSchema,
      description: z.string(),
    })
    .strict(),
  z
    .object({
      ...compiledSubagentNodeBaseFields,
      agent: compiledAgentResourcesSchema,
      configResolver: compiledDynamicSubagentDefinitionSchema,
    })
    .strict(),
]);

export const compiledAgentManifestSchema = z
  .object({
    ...compiledAgentResourceFields,
    config: compiledAgentConfigSchema,
    kind: z.literal(COMPILED_AGENT_MANIFEST_KIND),
    subagents: z.array(compiledSubagentNodeSchema),
    version: z.literal(COMPILED_AGENT_MANIFEST_VERSION),
  })
  .strict();
