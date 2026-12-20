import { isMountId } from "#client/extension-mount.js";
import type {
  AgentInfoChannelEntry,
  AgentInfoConnectionEntry,
  AgentInfoDynamicResolverEntry,
  AgentInfoEntry,
  AgentInfoHookEntry,
  AgentInfoInstructionsEntry,
  AgentInfoMemoryEntry,
  AgentInfoRemoteAgentEntry,
  AgentInfoResult,
  AgentInfoSandboxEntry,
  AgentInfoScheduleEntry,
  AgentInfoSkillEntry,
  AgentInfoSource,
  AgentInfoSubagentEntry,
  AgentInfoToolEntry,
} from "./agent-info-types.js";

export const AGENT_INFO_VERSION = 5;

export type AgentInfoValidationResult =
  | { readonly success: true; readonly data: AgentInfoResult }
  | { readonly success: false; readonly issues: readonly string[] };

type PathSegment = string | number;
type ValidationContext = { readonly issues: string[] };
type ObjectRecord = Record<string, unknown>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const SOURCE_KINDS = new Set(["markdown", "module", "skill-package"] as const);
const CHATGPT_STATES = new Set([
  "checking",
  "ready",
  "signed-out",
  "reauth-required",
  "unavailable",
] as const);
const GATEWAY_CREDENTIALS = new Set(["api-key", "oidc", "oauth"] as const);
const REASONING_VALUES = new Set([
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const);
const INSTRUCTION_ROLES = new Set(["system", "user"] as const);
const CHANNEL_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "WEBSOCKET",
] as const);
const SOURCE_FORMS = new Set(["derived", "direct"] as const);
const SOURCE_LAYERS = new Set([
  "framework-default",
  "extension-package",
  "extension-override",
  "application",
] as const);
const KERNEL_EFFECT_ACTIONS = new Set(["subagent-call", "workflow-tool-call"] as const);
const KERNEL_EFFECT_AUDIENCES = new Set(["root-session"] as const);
const KERNEL_EFFECT_KINDS = new Set(["dispatch", "provider-tool"] as const);
const COMPOSITION_DIAGNOSTIC_KINDS = new Set(["disabled", "shadowed"] as const);
const AGENT_MODES = new Set(["development", "production"] as const);

function formatPath(path: readonly PathSegment[]): string {
  return path.join(".");
}

function addIssue(ctx: ValidationContext, path: readonly PathSegment[], message: string): void {
  const prefix = formatPath(path);
  ctx.issues.push(prefix.length === 0 ? message : `${prefix}: ${message}`);
}

function asRecord(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): ObjectRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    addIssue(ctx, path, "Expected object");
    return undefined;
  }
  return value as ObjectRecord;
}

function readString(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): string | undefined {
  if (typeof value !== "string") {
    addIssue(ctx, path, "Expected string");
    return undefined;
  }
  return value;
}

function readOptionalString(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): string | undefined {
  if (value === undefined) return undefined;
  return readString(value, ctx, path);
}

function readBoolean(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): boolean | undefined {
  if (typeof value !== "boolean") {
    addIssue(ctx, path, "Expected boolean");
    return undefined;
  }
  return value;
}

function readNumber(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    addIssue(ctx, path, "Expected number");
    return undefined;
  }
  return value;
}

function readOptionalNumber(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): number | undefined {
  if (value === undefined) return undefined;
  return readNumber(value, ctx, path);
}

function readOpenEnum<TValue extends string>(
  value: unknown,
  allowed: ReadonlySet<TValue>,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): TValue | "unrecognized" | undefined {
  if (typeof value !== "string") {
    addIssue(ctx, path, "Expected string");
    return undefined;
  }
  return allowed.has(value as TValue) ? (value as TValue) : "unrecognized";
}

function readArray<TItem>(
  value: unknown,
  parseItem: (
    item: unknown,
    ctx: ValidationContext,
    path: readonly PathSegment[],
  ) => TItem | undefined,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): TItem[] | undefined {
  if (!Array.isArray(value)) {
    addIssue(ctx, path, "Expected array");
    return undefined;
  }
  const result: TItem[] = [];
  let ok = true;
  for (let index = 0; index < value.length; index += 1) {
    const parsed = parseItem(value[index], ctx, [...path, index]);
    if (parsed === undefined) {
      ok = false;
    } else {
      result.push(parsed);
    }
  }
  return ok ? result : undefined;
}

function readStringRecord(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): Record<string, string> | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const result: Record<string, string> = {};
  let ok = true;
  for (const [key, entry] of Object.entries(record)) {
    const parsed = readString(entry, ctx, [...path, key]);
    if (parsed === undefined) ok = false;
    else result[key] = parsed;
  }
  return ok ? result : undefined;
}

function readOwner(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoSource["owner"] | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  if (record.kind === "application") {
    return { kind: "application" };
  }
  if (record.kind === "framework") {
    const feature = readString(record.feature, ctx, [...path, "feature"]);
    return feature === undefined ? undefined : { feature, kind: "framework" };
  }
  if (record.kind === "extension") {
    const namespace = readString(record.namespace, ctx, [...path, "namespace"]);
    const packageName = readString(record.packageName, ctx, [...path, "packageName"]);
    let mountId: string | undefined;
    if (record.mountId !== undefined) {
      if (!isMountId(record.mountId)) {
        addIssue(ctx, [...path, "mountId"], "Expected non-empty string");
        return undefined;
      }
      mountId = record.mountId;
    }
    if (namespace === undefined || packageName === undefined) return undefined;
    return mountId === undefined
      ? { kind: "extension", namespace, packageName }
      : { kind: "extension", mountId, namespace, packageName };
  }
  addIssue(ctx, [...path, "kind"], "Invalid owner kind");
  return undefined;
}

type ModuleBacking = NonNullable<AgentInfoSource["binding"]>["backing"];
type Binding = NonNullable<AgentInfoSource["binding"]>;

function readModuleBacking(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): ModuleBacking | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  if (record.kind === "filesystem") {
    const externalDependencies = readArray(record.externalDependencies, readString, ctx, [
      ...path,
      "externalDependencies",
    ]);
    const sourcePath = readString(record.sourcePath, ctx, [...path, "sourcePath"]);
    const mountId = readOptionalString(record.mountId, ctx, [...path, "mountId"]);
    let extensionScope: { readonly namespace: string; readonly sourceRoot: string } | undefined;
    if (record.extensionScope !== undefined) {
      const scopeRecord = asRecord(record.extensionScope, ctx, [...path, "extensionScope"]);
      if (scopeRecord === undefined) return undefined;
      const namespace = readString(scopeRecord.namespace, ctx, [
        ...path,
        "extensionScope",
        "namespace",
      ]);
      const sourceRoot = readString(scopeRecord.sourceRoot, ctx, [
        ...path,
        "extensionScope",
        "sourceRoot",
      ]);
      if (namespace === undefined || sourceRoot === undefined) return undefined;
      extensionScope = { namespace, sourceRoot };
    }
    if (
      externalDependencies === undefined ||
      sourcePath === undefined ||
      (record.mountId !== undefined && mountId === undefined)
    ) {
      return undefined;
    }
    const result: Mutable<Extract<ModuleBacking, { readonly kind: "filesystem" }>> = {
      externalDependencies,
      kind: "filesystem",
      sourcePath,
    };
    if (extensionScope !== undefined) result.extensionScope = extensionScope;
    if (mountId !== undefined) result.mountId = mountId;
    return result;
  }
  if (record.kind === "programmatic") {
    const moduleId = readString(record.moduleId, ctx, [...path, "moduleId"]);
    const registryId = readString(record.registryId, ctx, [...path, "registryId"]);
    const revision = readString(record.revision, ctx, [...path, "revision"]);
    const mountId = readOptionalString(record.mountId, ctx, [...path, "mountId"]);
    const semanticRevision = readOptionalString(record.semanticRevision, ctx, [
      ...path,
      "semanticRevision",
    ]);
    if (
      moduleId === undefined ||
      registryId === undefined ||
      revision === undefined ||
      (record.mountId !== undefined && mountId === undefined) ||
      (record.semanticRevision !== undefined && semanticRevision === undefined)
    ) {
      return undefined;
    }
    const result: Mutable<Extract<ModuleBacking, { readonly kind: "programmatic" }>> = {
      kind: "programmatic",
      moduleId,
      registryId,
      revision,
    };
    if (mountId !== undefined) result.mountId = mountId;
    if (semanticRevision !== undefined) result.semanticRevision = semanticRevision;
    return result;
  }
  addIssue(ctx, [...path, "kind"], "Invalid module backing kind");
  return undefined;
}

function readBinding(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): Binding | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const backing = readModuleBacking(record.backing, ctx, [...path, "backing"]);
  const logicalPath = readString(record.logicalPath, ctx, [...path, "logicalPath"]);
  const owner = readOwner(record.owner, ctx, [...path, "owner"]);
  if (backing === undefined || logicalPath === undefined || owner === undefined) return undefined;
  return { backing, logicalPath, owner };
}

function readSource(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoSource | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const binding =
    record.binding === undefined
      ? undefined
      : readBinding(record.binding, ctx, [...path, "binding"]);
  const exportName = readOptionalString(record.exportName, ctx, [...path, "exportName"]);
  const logicalPath = readString(record.logicalPath, ctx, [...path, "logicalPath"]);
  const owner = readOwner(record.owner, ctx, [...path, "owner"]);
  const sourceId = readString(record.sourceId, ctx, [...path, "sourceId"]);
  const sourceKind = readOpenEnum(record.sourceKind, SOURCE_KINDS, ctx, [...path, "sourceKind"]);
  if (
    (record.binding !== undefined && binding === undefined) ||
    (record.exportName !== undefined && exportName === undefined) ||
    logicalPath === undefined ||
    owner === undefined ||
    sourceId === undefined ||
    sourceKind === undefined
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoSource> = {
    logicalPath,
    owner,
    sourceId,
    sourceKind,
  };
  if (binding !== undefined) result.binding = binding;
  if (exportName !== undefined) result.exportName = exportName;
  return result;
}

function readEntry(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const source = readSource(record, ctx, path);
  const name = readString(record.name, ctx, [...path, "name"]);
  if (source === undefined || name === undefined) return undefined;
  return { ...source, name };
}

function readDynamicResolver(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoDynamicResolverEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const source = readSource(record, ctx, path);
  const slug = readString(record.slug, ctx, [...path, "slug"]);
  if (source === undefined || slug === undefined) return undefined;
  return { ...source, slug };
}

type ModelEndpoint = NonNullable<
  Extract<AgentInfoResult["agent"]["model"], { readonly id: string }>["endpoint"]
>;

function readModelEndpoint(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): ModelEndpoint | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  if (record.kind === "external") {
    const provider = readString(record.provider, ctx, [...path, "provider"]);
    return provider === undefined ? undefined : { kind: "external", provider };
  }
  if (record.kind === "chatgpt") {
    const state = readOpenEnum(record.state, CHATGPT_STATES, ctx, [...path, "state"]);
    const accountLabel = readOptionalString(record.accountLabel, ctx, [...path, "accountLabel"]);
    if (state === undefined || (record.accountLabel !== undefined && accountLabel === undefined)) {
      return undefined;
    }
    const result: Mutable<Extract<ModelEndpoint, { readonly kind: "chatgpt" }>> = {
      kind: "chatgpt",
      state,
    };
    if (accountLabel !== undefined) result.accountLabel = accountLabel;
    return result;
  }
  if (record.kind === "gateway") {
    if (record.connected === true) {
      const credential = readOpenEnum(record.credential, GATEWAY_CREDENTIALS, ctx, [
        ...path,
        "credential",
      ]);
      const team = readOptionalString(record.team, ctx, [...path, "team"]);
      if (credential === undefined || (record.team !== undefined && team === undefined)) {
        return undefined;
      }
      const result: Mutable<
        Extract<ModelEndpoint, { readonly kind: "gateway"; readonly connected: true }>
      > = {
        connected: true,
        credential,
        kind: "gateway",
      };
      if (team !== undefined) result.team = team;
      return result;
    }
    if (record.connected === false) {
      return { connected: false, kind: "gateway" };
    }
    addIssue(ctx, [...path, "connected"], "Expected boolean");
    return undefined;
  }
  addIssue(ctx, [...path, "kind"], "Invalid model endpoint");
  return undefined;
}

type ModelBaseFields = {
  contextWindowTokens?: number;
  providerOptions?: unknown;
  reasoning?: NonNullable<AgentInfoResult["agent"]["model"]["reasoning"]>;
  source?: AgentInfoSource;
};

function readAgentModel(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoResult["agent"]["model"] | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const contextWindowTokens = readOptionalNumber(record.contextWindowTokens, ctx, [
    ...path,
    "contextWindowTokens",
  ]);
  const source =
    record.source === undefined ? undefined : readSource(record.source, ctx, [...path, "source"]);
  const reasoning =
    typeof record.reasoning === "string" &&
    REASONING_VALUES.has(
      record.reasoning as typeof REASONING_VALUES extends ReadonlySet<infer T> ? T : never,
    )
      ? (record.reasoning as NonNullable<AgentInfoResult["agent"]["model"]["reasoning"]>)
      : undefined;
  const base: ModelBaseFields = {};
  if (contextWindowTokens !== undefined) base.contextWindowTokens = contextWindowTokens;
  if (Object.hasOwn(record, "providerOptions") && record.providerOptions !== undefined) {
    base.providerOptions = record.providerOptions;
  }
  if (reasoning !== undefined) base.reasoning = reasoning;
  if (source !== undefined) base.source = source;

  const routingRecord = asRecord(record.routing, ctx, [...path, "routing"]);
  if (
    routingRecord === undefined ||
    (record.contextWindowTokens !== undefined && contextWindowTokens === undefined) ||
    (record.source !== undefined && source === undefined)
  ) {
    return undefined;
  }
  if (routingRecord.kind === "dynamic") {
    if (record.endpoint !== undefined) {
      addIssue(ctx, [...path, "endpoint"], "Expected undefined");
      return undefined;
    }
    if (record.id !== undefined) {
      addIssue(ctx, [...path, "id"], "Expected undefined");
      return undefined;
    }
    const resolver = readDynamicResolver(routingRecord.resolver, ctx, [
      ...path,
      "routing",
      "resolver",
    ]);
    if (resolver === undefined) return undefined;
    return { ...base, routing: { kind: "dynamic", resolver } };
  }
  const id = readString(record.id, ctx, [...path, "id"]);
  const endpoint =
    record.endpoint === undefined
      ? undefined
      : readModelEndpoint(record.endpoint, ctx, [...path, "endpoint"]);
  let routing:
    | { readonly kind: "gateway"; readonly target: string; readonly byok?: string }
    | { readonly kind: "external"; readonly provider: string }
    | undefined;
  if (routingRecord.kind === "gateway") {
    const target = readString(routingRecord.target, ctx, [...path, "routing", "target"]);
    const byok = readOptionalString(routingRecord.byok, ctx, [...path, "routing", "byok"]);
    if (target !== undefined && (routingRecord.byok === undefined || byok !== undefined)) {
      const gatewayRouting: { kind: "gateway"; target: string; byok?: string } = {
        kind: "gateway",
        target,
      };
      if (byok !== undefined) gatewayRouting.byok = byok;
      routing = gatewayRouting;
    }
  } else if (routingRecord.kind === "external") {
    const provider = readString(routingRecord.provider, ctx, [...path, "routing", "provider"]);
    if (provider !== undefined) {
      routing = { kind: "external", provider };
    }
  } else {
    addIssue(ctx, [...path, "routing", "kind"], "Invalid model routing kind");
  }
  if (
    id === undefined ||
    routing === undefined ||
    (record.endpoint !== undefined && endpoint === undefined)
  ) {
    return undefined;
  }
  const result: Mutable<Extract<AgentInfoResult["agent"]["model"], { readonly id: string }>> = {
    ...base,
    id,
    routing,
  };
  if (endpoint !== undefined) result.endpoint = endpoint;
  return result;
}

function readTool(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoToolEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const entry = readEntry(record, ctx, path);
  const description = readString(record.description, ctx, [...path, "description"]);
  const hasAuth = readBoolean(record.hasAuth, ctx, [...path, "hasAuth"]);
  const hasExecute = readBoolean(record.hasExecute, ctx, [...path, "hasExecute"]);
  const hasModelOutputProjection = readBoolean(record.hasModelOutputProjection, ctx, [
    ...path,
    "hasModelOutputProjection",
  ]);
  const hasOutputSchema = readBoolean(record.hasOutputSchema, ctx, [...path, "hasOutputSchema"]);
  const requiresApproval = readBoolean(record.requiresApproval, ctx, [...path, "requiresApproval"]);
  if (
    entry === undefined ||
    description === undefined ||
    hasAuth === undefined ||
    hasExecute === undefined ||
    hasModelOutputProjection === undefined ||
    hasOutputSchema === undefined ||
    requiresApproval === undefined
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoToolEntry> = {
    ...entry,
    description,
    hasAuth,
    hasExecute,
    hasModelOutputProjection,
    hasOutputSchema,
    inputSchema: record.inputSchema,
    requiresApproval,
  };
  if (Object.hasOwn(record, "outputSchema") && record.outputSchema !== undefined) {
    result.outputSchema = record.outputSchema;
  }
  return result;
}

function readSkill(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoSkillEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const entry = readEntry(record, ctx, path);
  const description = readString(record.description, ctx, [...path, "description"]);
  const license = readOptionalString(record.license, ctx, [...path, "license"]);
  const markdown = readString(record.markdown, ctx, [...path, "markdown"]);
  const metadata =
    record.metadata === undefined
      ? undefined
      : readStringRecord(record.metadata, ctx, [...path, "metadata"]);
  if (
    entry === undefined ||
    description === undefined ||
    (record.license !== undefined && license === undefined) ||
    markdown === undefined ||
    (record.metadata !== undefined && metadata === undefined)
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoSkillEntry> = {
    ...entry,
    description,
    markdown,
  };
  if (license !== undefined) result.license = license;
  if (metadata !== undefined) result.metadata = metadata;
  return result;
}

function readInstructions(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoInstructionsEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const entry = readEntry(record, ctx, path);
  const content = readString(record.content, ctx, [...path, "content"]);
  const role = readOpenEnum(record.role, INSTRUCTION_ROLES, ctx, [...path, "role"]);
  if (entry === undefined || content === undefined || role === undefined) return undefined;
  return { ...entry, content, role };
}

function readSchedule(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoScheduleEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const entry = readEntry(record, ctx, path);
  const cron = readString(record.cron, ctx, [...path, "cron"]);
  const timezone = readOptionalString(record.timezone, ctx, [...path, "timezone"]);
  const hasRun = readBoolean(record.hasRun, ctx, [...path, "hasRun"]);
  const markdown = readOptionalString(record.markdown, ctx, [...path, "markdown"]);
  if (
    entry === undefined ||
    cron === undefined ||
    (record.timezone !== undefined && timezone === undefined) ||
    hasRun === undefined ||
    (record.markdown !== undefined && markdown === undefined)
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoScheduleEntry> = {
    ...entry,
    cron,
    hasRun,
  };
  if (markdown !== undefined) result.markdown = markdown;
  if (timezone !== undefined) result.timezone = timezone;
  return result;
}

function readChannelRoute(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoChannelEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const entry = readEntry(record, ctx, path);
  const adapterKind = readOptionalString(record.adapterKind, ctx, [...path, "adapterKind"]);
  const method = readOpenEnum(record.method, CHANNEL_METHODS, ctx, [...path, "method"]);
  const urlPath = readString(record.urlPath, ctx, [...path, "urlPath"]);
  if (
    entry === undefined ||
    (record.adapterKind !== undefined && adapterKind === undefined) ||
    method === undefined ||
    urlPath === undefined
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoChannelEntry> = {
    ...entry,
    method,
    urlPath,
  };
  if (adapterKind !== undefined) result.adapterKind = adapterKind;
  return result;
}

function readSourceDescriptor(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoResult["channels"]["shadowed"][number]["source"] | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const backingRecord = asRecord(record.backing, ctx, [...path, "backing"]);
  let backing:
    | ModuleBacking
    | { readonly kind: "resource"; readonly sourcePath: string }
    | undefined;
  if (backingRecord !== undefined) {
    if (backingRecord.kind === "resource") {
      const sourcePath = readString(backingRecord.sourcePath, ctx, [
        ...path,
        "backing",
        "sourcePath",
      ]);
      if (sourcePath !== undefined) backing = { kind: "resource", sourcePath };
    } else {
      backing = readModuleBacking(backingRecord, ctx, [...path, "backing"]);
    }
  }
  const form = readOpenEnum(record.form, SOURCE_FORMS, ctx, [...path, "form"]);
  const layer = readOpenEnum(record.layer, SOURCE_LAYERS, ctx, [...path, "layer"]);
  const logicalPath = readString(record.logicalPath, ctx, [...path, "logicalPath"]);
  const owner = readOwner(record.owner, ctx, [...path, "owner"]);
  const sourceId = readString(record.sourceId, ctx, [...path, "sourceId"]);
  if (
    backing === undefined ||
    form === undefined ||
    layer === undefined ||
    logicalPath === undefined ||
    owner === undefined ||
    sourceId === undefined
  ) {
    return undefined;
  }
  return { backing, form, layer, logicalPath, owner, sourceId };
}

function readShadowedChannelRoute(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoResult["channels"]["shadowed"][number] | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const method = readOpenEnum(record.method, CHANNEL_METHODS, ctx, [...path, "method"]);
  const source = readSourceDescriptor(record.source, ctx, [...path, "source"]);
  const urlPath = readString(record.urlPath, ctx, [...path, "urlPath"]);
  const winnerSourceId = readString(record.winnerSourceId, ctx, [...path, "winnerSourceId"]);
  if (
    method === undefined ||
    source === undefined ||
    urlPath === undefined ||
    winnerSourceId === undefined
  ) {
    return undefined;
  }
  return { method, source, urlPath, winnerSourceId };
}

function readConnection(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoConnectionEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const source = readSource(record, ctx, path);
  const connectionName = readString(record.connectionName, ctx, [...path, "connectionName"]);
  const description = readString(record.description, ctx, [...path, "description"]);
  const hasApproval = readBoolean(record.hasApproval, ctx, [...path, "hasApproval"]);
  const hasAuthorization = readBoolean(record.hasAuthorization, ctx, [...path, "hasAuthorization"]);
  const hasHeaders = readBoolean(record.hasHeaders, ctx, [...path, "hasHeaders"]);
  const protocol = readString(record.protocol, ctx, [...path, "protocol"]);
  const url = readString(record.url, ctx, [...path, "url"]);
  if (
    source === undefined ||
    connectionName === undefined ||
    description === undefined ||
    hasApproval === undefined ||
    hasAuthorization === undefined ||
    hasHeaders === undefined ||
    protocol === undefined ||
    url === undefined
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoConnectionEntry> = {
    ...source,
    connectionName,
    description,
    hasApproval,
    hasAuthorization,
    hasHeaders,
    protocol,
    url,
  };
  if (Object.hasOwn(record, "toolFilter") && record.toolFilter !== undefined) {
    result.toolFilter = record.toolFilter;
  }
  return result;
}

function readHook(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoHookEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const source = readSource(record, ctx, path);
  const eventNames = readArray(record.eventNames, readString, ctx, [...path, "eventNames"]);
  const slug = readString(record.slug, ctx, [...path, "slug"]);
  if (source === undefined || eventNames === undefined || slug === undefined) return undefined;
  return { ...source, eventNames, slug };
}

function readMemory(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoMemoryEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const source = readSource(record, ctx, path);
  const description = readOptionalString(record.description, ctx, [...path, "description"]);
  const slot = readString(record.slot, ctx, [...path, "slot"]);
  if (
    source === undefined ||
    (record.description !== undefined && description === undefined) ||
    slot === undefined
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoMemoryEntry> = { ...source, slot };
  if (description !== undefined) result.description = description;
  return result;
}

function readSandbox(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoSandboxEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const source = readSource(record, ctx, path);
  const provider = readOptionalString(record.provider, ctx, [...path, "provider"]);
  const environmentExportName = readOptionalString(record.environmentExportName, ctx, [
    ...path,
    "environmentExportName",
  ]);
  const revisionHash = readString(record.revisionHash, ctx, [...path, "revisionHash"]);
  if (
    source === undefined ||
    (record.provider !== undefined && provider === undefined) ||
    (record.environmentExportName !== undefined && environmentExportName === undefined) ||
    revisionHash === undefined
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoSandboxEntry> = { ...source, revisionHash };
  if (environmentExportName !== undefined) result.environmentExportName = environmentExportName;
  if (provider !== undefined) result.provider = provider;
  return result;
}

function readSubagent(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoSubagentEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const entry = readEntry(record, ctx, path);
  const configResolver =
    record.configResolver === undefined
      ? undefined
      : readDynamicResolver(record.configResolver, ctx, [...path, "configResolver"]);
  const description = readOptionalString(record.description, ctx, [...path, "description"]);
  const entryPath = readString(record.entryPath, ctx, [...path, "entryPath"]);
  const nodeId = readString(record.nodeId, ctx, [...path, "nodeId"]);
  const parentNodeId = readString(record.parentNodeId, ctx, [...path, "parentNodeId"]);
  const rootPath = readString(record.rootPath, ctx, [...path, "rootPath"]);
  const summaryRecord = asRecord(record.summary, ctx, [...path, "summary"]);
  let summary: AgentInfoSubagentEntry["summary"] | undefined;
  if (summaryRecord !== undefined) {
    const channels = readNumber(summaryRecord.channels, ctx, [...path, "summary", "channels"]);
    const connections = readNumber(summaryRecord.connections, ctx, [
      ...path,
      "summary",
      "connections",
    ]);
    const hooks = readNumber(summaryRecord.hooks, ctx, [...path, "summary", "hooks"]);
    const instructions = readNumber(summaryRecord.instructions, ctx, [
      ...path,
      "summary",
      "instructions",
    ]);
    const memories = readNumber(summaryRecord.memories, ctx, [...path, "summary", "memories"]);
    const schedules = readNumber(summaryRecord.schedules, ctx, [...path, "summary", "schedules"]);
    const skills = readNumber(summaryRecord.skills, ctx, [...path, "summary", "skills"]);
    const tools = readNumber(summaryRecord.tools, ctx, [...path, "summary", "tools"]);
    if (
      channels !== undefined &&
      connections !== undefined &&
      hooks !== undefined &&
      instructions !== undefined &&
      memories !== undefined &&
      schedules !== undefined &&
      skills !== undefined &&
      tools !== undefined
    ) {
      summary = { channels, connections, hooks, instructions, memories, schedules, skills, tools };
    }
  }
  if (
    entry === undefined ||
    (record.configResolver !== undefined && configResolver === undefined) ||
    (record.description !== undefined && description === undefined) ||
    entryPath === undefined ||
    nodeId === undefined ||
    parentNodeId === undefined ||
    rootPath === undefined ||
    summary === undefined
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoSubagentEntry> = {
    ...entry,
    entryPath,
    nodeId,
    parentNodeId,
    rootPath,
    summary,
  };
  if (configResolver !== undefined) result.configResolver = configResolver;
  if (description !== undefined) result.description = description;
  return result;
}

function readRemoteAgent(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoRemoteAgentEntry | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const entry = readEntry(record, ctx, path);
  const description = readString(record.description, ctx, [...path, "description"]);
  const nodeId = readString(record.nodeId, ctx, [...path, "nodeId"]);
  const parentNodeId = readString(record.parentNodeId, ctx, [...path, "parentNodeId"]);
  const url = readOptionalString(record.url, ctx, [...path, "url"]);
  if (
    entry === undefined ||
    description === undefined ||
    nodeId === undefined ||
    parentNodeId === undefined ||
    (record.url !== undefined && url === undefined)
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoRemoteAgentEntry> = {
    ...entry,
    description,
    nodeId,
    parentNodeId,
  };
  if (url !== undefined) result.url = url;
  return result;
}

function readKernelEffect(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoResult["kernelEffects"][number] | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const action =
    record.action === undefined
      ? undefined
      : readOpenEnum(record.action, KERNEL_EFFECT_ACTIONS, ctx, [...path, "action"]);
  const audience = readArray(
    record.audience,
    (item, innerCtx, innerPath) => readOpenEnum(item, KERNEL_EFFECT_AUDIENCES, innerCtx, innerPath),
    ctx,
    [...path, "audience"],
  );
  const kind = readOpenEnum(record.kind, KERNEL_EFFECT_KINDS, ctx, [...path, "kind"]);
  const sourceId = readString(record.sourceId, ctx, [...path, "sourceId"]);
  if (
    (record.action !== undefined && action === undefined) ||
    audience === undefined ||
    kind === undefined ||
    sourceId === undefined
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoResult["kernelEffects"][number]> = {
    audience,
    kind,
    sourceId,
  };
  if (action !== undefined) result.action = action;
  return result;
}

function readCompositionDiagnostic(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): AgentInfoResult["composition"]["disabled"][number] | undefined {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return undefined;
  const kind = readOpenEnum(record.kind, COMPOSITION_DIAGNOSTIC_KINDS, ctx, [...path, "kind"]);
  const logicalPath = readString(record.logicalPath, ctx, [...path, "logicalPath"]);
  const owner = readOwner(record.owner, ctx, [...path, "owner"]);
  const sourceId = readString(record.sourceId, ctx, [...path, "sourceId"]);
  const winnerSourceId = readOptionalString(record.winnerSourceId, ctx, [
    ...path,
    "winnerSourceId",
  ]);
  if (
    kind === undefined ||
    logicalPath === undefined ||
    owner === undefined ||
    sourceId === undefined ||
    (record.winnerSourceId !== undefined && winnerSourceId === undefined)
  ) {
    return undefined;
  }
  const result: Mutable<AgentInfoResult["composition"]["disabled"][number]> = {
    kind,
    logicalPath,
    owner,
    sourceId,
  };
  if (winnerSourceId !== undefined) result.winnerSourceId = winnerSourceId;
  return result;
}

function validateAgentInfoInvariants(value: AgentInfoResult, ctx: ValidationContext): void {
  const assertUnique = <Entry>(
    entries: readonly Entry[],
    identity: (entry: Entry) => string | undefined,
    path: readonly PathSegment[],
  ) => {
    const seen = new Set<string>();
    entries.forEach((entry, index) => {
      const key = identity(entry);
      if (key === undefined) return;
      if (seen.has(key)) {
        addIssue(ctx, [...path, index], `Duplicate public identity "${key}".`);
      }
      seen.add(key);
    });
  };
  const assertTotal = (
    total: number,
    entries: readonly unknown[],
    path: readonly PathSegment[],
  ) => {
    if (!Number.isSafeInteger(total) || total < 0 || total !== entries.length) {
      addIssue(ctx, path, `Expected total ${entries.length}, received ${total}.`);
    }
  };

  assertUnique(value.tools.static, (entry) => entry.name, ["tools", "static"]);
  assertUnique(value.tools.dynamic, (entry) => entry.slug, ["tools", "dynamic"]);
  assertUnique(value.skills.static, (entry) => entry.name, ["skills", "static"]);
  assertUnique(value.skills.dynamic, (entry) => entry.slug, ["skills", "dynamic"]);
  assertUnique(value.instructions.static, (entry) => entry.name, ["instructions", "static"]);
  assertUnique(value.instructions.dynamic, (entry) => entry.slug, ["instructions", "dynamic"]);
  assertUnique(value.schedules, (entry) => entry.name, ["schedules"]);
  assertUnique(value.connections, (entry) => entry.connectionName, ["connections"]);
  assertUnique(value.hooks, (entry) => entry.slug, ["hooks"]);
  assertUnique(value.memories, (entry) => entry.slot, ["memories"]);
  assertUnique(
    value.channels.routes,
    (entry) =>
      entry.method === "unrecognized"
        ? undefined
        : `${entry.method} ${normalizeRoutePattern(entry.urlPath)}`,
    ["channels", "routes"],
  );
  assertUnique(value.subagents.local, (entry) => entry.nodeId, ["subagents", "local"]);
  assertUnique(value.remoteAgents.entries, (entry) => entry.nodeId, ["remoteAgents", "entries"]);
  assertTotal(value.subagents.total, value.subagents.local, ["subagents", "total"]);
  assertTotal(value.remoteAgents.total, value.remoteAgents.entries, ["remoteAgents", "total"]);

  const boundSources: ReadonlyArray<readonly [AgentInfoSource, readonly PathSegment[]]> = [
    [value.agent.config, ["agent", "config"]],
    ...(value.agent.model.source === undefined
      ? []
      : ([[value.agent.model.source, ["agent", "model", "source"]]] as const)),
    ...(value.agent.model.routing.kind === "dynamic"
      ? ([[value.agent.model.routing.resolver, ["agent", "model", "routing", "resolver"]]] as const)
      : []),
    ...value.channels.routes.map((entry, index) => [entry, ["channels", "routes", index]] as const),
    ...value.connections.map((entry, index) => [entry, ["connections", index]] as const),
    ...value.hooks.map((entry, index) => [entry, ["hooks", index]] as const),
    ...value.instructions.dynamic.map(
      (entry, index) => [entry, ["instructions", "dynamic", index]] as const,
    ),
    ...value.instructions.static.map(
      (entry, index) => [entry, ["instructions", "static", index]] as const,
    ),
    ...value.memories.map((entry, index) => [entry, ["memories", index]] as const),
    ...(value.instrumentation === undefined
      ? []
      : ([[value.instrumentation, ["instrumentation"]]] as const)),
    ...value.remoteAgents.entries.map(
      (entry, index) => [entry, ["remoteAgents", "entries", index]] as const,
    ),
    ...value.schedules.map((entry, index) => [entry, ["schedules", index]] as const),
    ...value.skills.dynamic.map((entry, index) => [entry, ["skills", "dynamic", index]] as const),
    ...value.skills.static.map((entry, index) => [entry, ["skills", "static", index]] as const),
    ...value.subagents.local.flatMap((entry, index) =>
      entry.configResolver === undefined
        ? []
        : ([[entry.configResolver, ["subagents", "local", index, "configResolver"]]] as const),
    ),
    ...value.tools.dynamic.map((entry, index) => [entry, ["tools", "dynamic", index]] as const),
    ...value.tools.static.map((entry, index) => [entry, ["tools", "static", index]] as const),
    [value.sandbox, ["sandbox"]],
  ];
  for (const [entry, path] of boundSources) {
    if (entry.sourceKind === "module" && entry.binding === undefined) {
      addIssue(ctx, [...path, "binding"], "Module source is missing its compiled binding.");
      continue;
    }
    if (
      entry.sourceKind !== "module" &&
      entry.sourceKind !== "unrecognized" &&
      entry.binding !== undefined
    ) {
      addIssue(
        ctx,
        [...path, "binding"],
        `${entry.sourceKind} source cannot carry a module binding.`,
      );
      continue;
    }
    if (entry.binding === undefined) continue;
    if (entry.binding.logicalPath !== entry.logicalPath) {
      addIssue(
        ctx,
        [...path, "binding", "logicalPath"],
        "Source and binding logical paths do not match.",
      );
    }
    if (JSON.stringify(entry.binding.owner) !== JSON.stringify(entry.owner)) {
      addIssue(ctx, [...path, "binding", "owner"], "Source and binding owners do not match.");
    }
  }
}

export function parseAgentInfoResult(payload: unknown): AgentInfoValidationResult {
  const ctx: ValidationContext = { issues: [] };
  const record = asRecord(payload, ctx, []);
  if (record === undefined) {
    return { success: false, issues: ctx.issues };
  }

  const agentRecord = asRecord(record.agent, ctx, ["agent"]);
  let agent: AgentInfoResult["agent"] | undefined;
  if (agentRecord !== undefined) {
    const agentRoot = readString(agentRecord.agentRoot, ctx, ["agent", "agentRoot"]);
    const appRoot = readString(agentRecord.appRoot, ctx, ["agent", "appRoot"]);
    const configSource = readSource(agentRecord.config, ctx, ["agent", "config"]);
    const configRecord =
      typeof agentRecord.config === "object" &&
      agentRecord.config !== null &&
      !Array.isArray(agentRecord.config)
        ? (agentRecord.config as ObjectRecord)
        : undefined;
    const configBinding =
      configRecord === undefined
        ? undefined
        : readBinding(configRecord.binding, ctx, ["agent", "config", "binding"]);
    const description = readOptionalString(agentRecord.description, ctx, ["agent", "description"]);
    const model = readAgentModel(agentRecord.model, ctx, ["agent", "model"]);
    const name = readString(agentRecord.name, ctx, ["agent", "name"]);
    const nodeId = readString(agentRecord.nodeId, ctx, ["agent", "nodeId"]);
    if (
      agentRoot !== undefined &&
      appRoot !== undefined &&
      configSource !== undefined &&
      configBinding !== undefined &&
      (agentRecord.description === undefined || description !== undefined) &&
      model !== undefined &&
      name !== undefined &&
      nodeId !== undefined
    ) {
      const builtAgent: Mutable<AgentInfoResult["agent"]> = {
        agentRoot,
        appRoot,
        config: { ...configSource, binding: configBinding },
        model,
        name,
        nodeId,
      };
      if (description !== undefined) builtAgent.description = description;
      if (Object.hasOwn(agentRecord, "outputSchema") && agentRecord.outputSchema !== undefined) {
        builtAgent.outputSchema = agentRecord.outputSchema;
      }
      agent = builtAgent;
    }
  }

  const capabilitiesRecord = asRecord(record.capabilities, ctx, ["capabilities"]);
  const devRoutes =
    capabilitiesRecord === undefined
      ? undefined
      : readBoolean(capabilitiesRecord.devRoutes, ctx, ["capabilities", "devRoutes"]);

  const channelsRecord = asRecord(record.channels, ctx, ["channels"]);
  const routes =
    channelsRecord === undefined
      ? undefined
      : readArray(channelsRecord.routes, readChannelRoute, ctx, ["channels", "routes"]);
  const shadowedRoutes =
    channelsRecord === undefined
      ? undefined
      : readArray(channelsRecord.shadowed, readShadowedChannelRoute, ctx, ["channels", "shadowed"]);

  const compositionRecord = asRecord(record.composition, ctx, ["composition"]);
  const disabled =
    compositionRecord === undefined
      ? undefined
      : readArray(compositionRecord.disabled, readCompositionDiagnostic, ctx, [
          "composition",
          "disabled",
        ]);
  const shadowed =
    compositionRecord === undefined
      ? undefined
      : readArray(compositionRecord.shadowed, readCompositionDiagnostic, ctx, [
          "composition",
          "shadowed",
        ]);

  const connections = readArray(record.connections, readConnection, ctx, ["connections"]);

  const diagnosticsRecord = asRecord(record.diagnostics, ctx, ["diagnostics"]);
  const discoveryErrors =
    diagnosticsRecord === undefined
      ? undefined
      : readNumber(diagnosticsRecord.discoveryErrors, ctx, ["diagnostics", "discoveryErrors"]);
  const discoveryWarnings =
    diagnosticsRecord === undefined
      ? undefined
      : readNumber(diagnosticsRecord.discoveryWarnings, ctx, ["diagnostics", "discoveryWarnings"]);

  const hooks = readArray(record.hooks, readHook, ctx, ["hooks"]);

  const instructionsRecord = asRecord(record.instructions, ctx, ["instructions"]);
  const dynamicInstructions =
    instructionsRecord === undefined
      ? undefined
      : readArray(instructionsRecord.dynamic, readDynamicResolver, ctx, [
          "instructions",
          "dynamic",
        ]);
  const staticInstructions =
    instructionsRecord === undefined
      ? undefined
      : readArray(instructionsRecord.static, readInstructions, ctx, ["instructions", "static"]);

  const instrumentation =
    record.instrumentation === undefined
      ? undefined
      : readSource(record.instrumentation, ctx, ["instrumentation"]);

  const kernelEffects = readArray(record.kernelEffects, readKernelEffect, ctx, ["kernelEffects"]);

  if (record.kind !== "eve-agent-info") {
    addIssue(ctx, ["kind"], 'Expected "eve-agent-info"');
  }

  const memories = readArray(record.memories, readMemory, ctx, ["memories"]);
  const mode = readOpenEnum(record.mode, AGENT_MODES, ctx, ["mode"]);

  const remoteAgentsRecord = asRecord(record.remoteAgents, ctx, ["remoteAgents"]);
  const remoteAgentEntries =
    remoteAgentsRecord === undefined
      ? undefined
      : readArray(remoteAgentsRecord.entries, readRemoteAgent, ctx, ["remoteAgents", "entries"]);
  const remoteAgentsTotal =
    remoteAgentsRecord === undefined
      ? undefined
      : readNumber(remoteAgentsRecord.total, ctx, ["remoteAgents", "total"]);

  const sandbox = readSandbox(record.sandbox, ctx, ["sandbox"]);
  const schedules = readArray(record.schedules, readSchedule, ctx, ["schedules"]);

  const skillsRecord = asRecord(record.skills, ctx, ["skills"]);
  const dynamicSkills =
    skillsRecord === undefined
      ? undefined
      : readArray(skillsRecord.dynamic, readDynamicResolver, ctx, ["skills", "dynamic"]);
  const staticSkills =
    skillsRecord === undefined
      ? undefined
      : readArray(skillsRecord.static, readSkill, ctx, ["skills", "static"]);

  const subagentsRecord = asRecord(record.subagents, ctx, ["subagents"]);
  const localSubagents =
    subagentsRecord === undefined
      ? undefined
      : readArray(subagentsRecord.local, readSubagent, ctx, ["subagents", "local"]);
  const subagentsTotal =
    subagentsRecord === undefined
      ? undefined
      : readNumber(subagentsRecord.total, ctx, ["subagents", "total"]);

  const toolsRecord = asRecord(record.tools, ctx, ["tools"]);
  const dynamicTools =
    toolsRecord === undefined
      ? undefined
      : readArray(toolsRecord.dynamic, readDynamicResolver, ctx, ["tools", "dynamic"]);
  const staticTools =
    toolsRecord === undefined
      ? undefined
      : readArray(toolsRecord.static, readTool, ctx, ["tools", "static"]);

  if (record.version !== AGENT_INFO_VERSION) {
    addIssue(ctx, ["version"], `Expected ${AGENT_INFO_VERSION}`);
  }

  const workspaceRecord = asRecord(record.workspace, ctx, ["workspace"]);
  const rootEntries =
    workspaceRecord === undefined
      ? undefined
      : readArray(workspaceRecord.rootEntries, readString, ctx, ["workspace", "rootEntries"]);

  if (
    ctx.issues.length > 0 ||
    agent === undefined ||
    devRoutes === undefined ||
    routes === undefined ||
    shadowedRoutes === undefined ||
    disabled === undefined ||
    shadowed === undefined ||
    connections === undefined ||
    discoveryErrors === undefined ||
    discoveryWarnings === undefined ||
    hooks === undefined ||
    dynamicInstructions === undefined ||
    staticInstructions === undefined ||
    (record.instrumentation !== undefined && instrumentation === undefined) ||
    kernelEffects === undefined ||
    memories === undefined ||
    mode === undefined ||
    remoteAgentEntries === undefined ||
    remoteAgentsTotal === undefined ||
    sandbox === undefined ||
    schedules === undefined ||
    dynamicSkills === undefined ||
    staticSkills === undefined ||
    localSubagents === undefined ||
    subagentsTotal === undefined ||
    dynamicTools === undefined ||
    staticTools === undefined ||
    workspaceRecord === undefined ||
    rootEntries === undefined
  ) {
    return { success: false, issues: ctx.issues };
  }

  const parsed: Mutable<AgentInfoResult> = {
    agent,
    capabilities: { devRoutes },
    channels: { routes, shadowed: shadowedRoutes },
    composition: { disabled, shadowed },
    connections,
    diagnostics: { discoveryErrors, discoveryWarnings },
    hooks,
    instructions: { dynamic: dynamicInstructions, static: staticInstructions },
    kernelEffects,
    kind: "eve-agent-info",
    memories,
    mode,
    remoteAgents: { entries: remoteAgentEntries, total: remoteAgentsTotal },
    sandbox,
    schedules,
    skills: { dynamic: dynamicSkills, static: staticSkills },
    subagents: { local: localSubagents, total: subagentsTotal },
    tools: { dynamic: dynamicTools, static: staticTools },
    version: AGENT_INFO_VERSION,
    workspace: { resourceRoot: workspaceRecord.resourceRoot, rootEntries },
  };
  if (instrumentation !== undefined) parsed.instrumentation = instrumentation;

  validateAgentInfoInvariants(parsed, ctx);
  if (ctx.issues.length > 0) {
    return { success: false, issues: ctx.issues };
  }
  return { success: true, data: parsed };
}

export function describeAgentInfoVersionMismatch(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const { kind, version } = payload as { kind?: unknown; version?: unknown };
  if (kind !== "eve-agent-info" || typeof version !== "number") return undefined;
  if (version === AGENT_INFO_VERSION) return undefined;
  const upgrade =
    version < AGENT_INFO_VERSION
      ? "Upgrade eve in the agent and redeploy it"
      : "Upgrade the eve package this client runs from";
  return `version: the server sent agent-info version ${version}, but this client reads version ${AGENT_INFO_VERSION}. ${upgrade}.`;
}

function normalizeRoutePattern(path: string): string {
  return path
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .map((segment) => (segment.startsWith(":") || /^\[[^\]]+\]$/.test(segment) ? ":" : segment))
    .join("/");
}

export type {
  AgentInfoResult,
  AgentInfoSource,
  AgentInfoEntry,
  AgentInfoToolEntry,
  AgentInfoDynamicResolverEntry,
  AgentInfoTools,
  AgentInfoSkillEntry,
  AgentInfoInstructionsEntry,
  AgentInfoInstructions,
  AgentInfoScheduleEntry,
  AgentInfoSubagentEntry,
  AgentInfoRemoteAgentEntry,
  AgentInfoChannelEntry,
  AgentInfoChannels,
  AgentInfoConnectionEntry,
  AgentInfoHookEntry,
  AgentInfoMemoryEntry,
  AgentInfoSandboxEntry,
} from "./agent-info-types.js";
