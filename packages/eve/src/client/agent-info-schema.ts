import { isMountId } from "#client/extension-mount.js";
import type { AgentInfoResult, AgentInfoSource } from "./agent-info-types.js";

export const AGENT_INFO_VERSION = 5;

export type AgentInfoValidationResult =
  | { readonly success: true; readonly data: AgentInfoResult }
  | { readonly success: false; readonly issues: readonly string[] };

type PathSegment = string | number;
type ValidationContext = { readonly issues: string[] };

const FAIL = Symbol("fail");
const ABSENT = Symbol("absent");

type ParseOutcome<T> = T | typeof FAIL | typeof ABSENT;
type Parser<T> = (
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
) => ParseOutcome<T>;

function addIssue(ctx: ValidationContext, path: readonly PathSegment[], message: string): void {
  ctx.issues.push(path.length === 0 ? message : `${path.join(".")}: ${message}`);
}

function asRecord(
  value: unknown,
  ctx: ValidationContext,
  path: readonly PathSegment[],
): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    addIssue(ctx, path, "Expected object");
    return undefined;
  }
  return value as Record<string, unknown>;
}

const str: Parser<string> = (value, ctx, path) => {
  if (typeof value !== "string") {
    addIssue(ctx, path, "Expected string");
    return FAIL;
  }
  return value;
};

const mountId: Parser<string> = (value, ctx, path) => {
  if (!isMountId(value)) {
    addIssue(ctx, path, "Expected mountId");
    return FAIL;
  }
  return value;
};

const bool: Parser<boolean> = (value, ctx, path) => {
  if (typeof value !== "boolean") {
    addIssue(ctx, path, "Expected boolean");
    return FAIL;
  }
  return value;
};

const num: Parser<number> = (value, ctx, path) => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    addIssue(ctx, path, "Expected number");
    return FAIL;
  }
  return value;
};

const any: Parser<unknown> = (value) => value;

const neverOpt: Parser<undefined> = (value, ctx, path) => {
  if (value === undefined) return ABSENT;
  addIssue(ctx, path, "Expected undefined");
  return FAIL;
};

function lit<const V extends string | number | boolean>(expected: V): Parser<V> {
  return (value, ctx, path) => {
    if (value !== expected) {
      addIssue(ctx, path, `Expected ${JSON.stringify(expected)}`);
      return FAIL;
    }
    return expected;
  };
}

function opt<T>(parser: Parser<T>): Parser<T | undefined> {
  return (value, ctx, path) => (value === undefined ? ABSENT : parser(value, ctx, path));
}

function openEnum<const Values extends readonly [string, ...string[]]>(
  values: Values,
): Parser<Values[number] | "unrecognized"> {
  const allowed = new Set<string>(values);
  return (value, ctx, path) => {
    if (typeof value !== "string") {
      addIssue(ctx, path, "Expected string");
      return FAIL;
    }
    return allowed.has(value) ? (value as Values[number]) : "unrecognized";
  };
}

function catchEnum<const Values extends readonly [string, ...string[]]>(
  values: Values,
): Parser<Values[number] | undefined> {
  const allowed = new Set<string>(values);
  return (value) =>
    typeof value === "string" && allowed.has(value) ? (value as Values[number]) : ABSENT;
}

function arr<T>(item: Parser<T>): Parser<T[]> {
  return (value, ctx, path) => {
    if (!Array.isArray(value)) {
      addIssue(ctx, path, "Expected array");
      return FAIL;
    }
    const result: T[] = [];
    let failed = false;
    for (let index = 0; index < value.length; index += 1) {
      const parsed = item(value[index], ctx, [...path, index]);
      if (parsed === FAIL || parsed === ABSENT) {
        failed = true;
      } else {
        result.push(parsed);
      }
    }
    return failed ? FAIL : result;
  };
}

function recordOf<T>(item: Parser<T>): Parser<Record<string, T>> {
  return (value, ctx, path) => {
    const record = asRecord(value, ctx, path);
    if (record === undefined) return FAIL;
    const result: Record<string, T> = {};
    let failed = false;
    for (const [key, entry] of Object.entries(record)) {
      const parsed = item(entry, ctx, [...path, key]);
      if (parsed === FAIL || parsed === ABSENT) {
        failed = true;
      } else {
        result[key] = parsed;
      }
    }
    return failed ? FAIL : result;
  };
}

function obj<T>(shape: Record<string, Parser<unknown>>): Parser<T> {
  const entries = Object.entries(shape);
  return (value, ctx, path) => {
    const record = asRecord(value, ctx, path);
    if (record === undefined) return FAIL;
    const result: Record<string, unknown> = {};
    let failed = false;
    for (const [key, parser] of entries) {
      const raw = Object.hasOwn(record, key) ? record[key] : undefined;
      const parsed = parser(raw, ctx, [...path, key]);
      if (parsed === FAIL) {
        failed = true;
      } else if (parsed !== ABSENT) {
        result[key] = parsed;
      }
    }
    return failed ? FAIL : (result as T);
  };
}

function byKind<T>(branches: Record<string, Parser<unknown>>): Parser<T> {
  return (value, ctx, path) => {
    const record = asRecord(value, ctx, path);
    if (record === undefined) return FAIL;
    const kind = record.kind;
    const branch =
      typeof kind === "string" && Object.hasOwn(branches, kind) ? branches[kind] : undefined;
    if (branch === undefined) {
      addIssue(ctx, [...path, "kind"], "Invalid kind");
      return FAIL;
    }
    return branch(record, ctx, path) as ParseOutcome<T>;
  };
}

const owner = byKind<AgentInfoSource["owner"]>({
  application: obj({ kind: lit("application") }),
  extension: obj({
    kind: lit("extension"),
    mountId: opt(mountId),
    namespace: str,
    packageName: str,
  }),
  framework: obj({ feature: str, kind: lit("framework") }),
});

const moduleBacking = byKind<NonNullable<AgentInfoSource["binding"]>["backing"]>({
  filesystem: obj({
    extensionScope: opt(obj({ namespace: str, sourceRoot: str })),
    externalDependencies: arr(str),
    kind: lit("filesystem"),
    mountId: opt(str),
    sourcePath: str,
  }),
  programmatic: obj({
    kind: lit("programmatic"),
    moduleId: str,
    mountId: opt(str),
    registryId: str,
    revision: str,
    semanticRevision: opt(str),
  }),
});

const binding = obj<NonNullable<AgentInfoSource["binding"]>>({
  backing: moduleBacking,
  logicalPath: str,
  owner,
});

const sourceShape = {
  binding: opt(binding),
  exportName: opt(str),
  logicalPath: str,
  owner,
  sourceId: str,
  sourceKind: openEnum(["markdown", "module", "skill-package"]),
};

const source = obj<AgentInfoSource>(sourceShape);
const entryShape = { ...sourceShape, name: str };
const dynamicResolver = obj({ ...sourceShape, slug: str });

const modelRouting = byKind({
  external: obj({ kind: lit("external"), provider: str }),
  gateway: obj({ byok: opt(str), kind: lit("gateway"), target: str }),
});

const gatewayConnectedEndpoint = obj({
  connected: lit(true),
  credential: openEnum(["api-key", "oidc", "oauth"]),
  kind: lit("gateway"),
  team: opt(str),
});

const gatewayDisconnectedEndpoint = obj({
  connected: lit(false),
  kind: lit("gateway"),
});

const modelEndpoint = byKind({
  chatgpt: obj({
    accountLabel: opt(str),
    kind: lit("chatgpt"),
    state: openEnum(["checking", "ready", "signed-out", "reauth-required", "unavailable"]),
  }),
  external: obj({ kind: lit("external"), provider: str }),
  gateway: (value, ctx, path) => {
    const record = asRecord(value, ctx, path);
    if (record === undefined) return FAIL;
    if (record.connected === true) return gatewayConnectedEndpoint(record, ctx, path);
    if (record.connected === false) return gatewayDisconnectedEndpoint(record, ctx, path);
    addIssue(ctx, [...path, "connected"], "Expected boolean");
    return FAIL;
  },
});

const modelBaseShape = {
  contextWindowTokens: opt(num),
  providerOptions: opt(any),
  reasoning: catchEnum(["provider-default", "none", "minimal", "low", "medium", "high", "xhigh"]),
  source: opt(source),
};

const staticModel = obj({
  ...modelBaseShape,
  endpoint: opt(modelEndpoint),
  id: str,
  routing: modelRouting,
});

const dynamicModel = obj({
  ...modelBaseShape,
  endpoint: neverOpt,
  id: neverOpt,
  routing: obj({ kind: lit("dynamic"), resolver: dynamicResolver }),
});

const agentModel: Parser<AgentInfoResult["agent"]["model"]> = (value, ctx, path) => {
  const record = asRecord(value, ctx, path);
  if (record === undefined) return FAIL;
  const routing = record.routing;
  const isDynamic =
    typeof routing === "object" &&
    routing !== null &&
    !Array.isArray(routing) &&
    (routing as { readonly kind?: unknown }).kind === "dynamic";
  return (isDynamic ? dynamicModel : staticModel)(record, ctx, path) as ParseOutcome<
    AgentInfoResult["agent"]["model"]
  >;
};

const tool = obj({
  ...entryShape,
  description: str,
  hasAuth: bool,
  hasExecute: bool,
  hasModelOutputProjection: bool,
  hasOutputSchema: bool,
  inputSchema: any,
  outputSchema: opt(any),
  requiresApproval: bool,
});

const skill = obj({
  ...entryShape,
  description: str,
  license: opt(str),
  markdown: str,
  metadata: opt(recordOf(str)),
});

const instructions = obj({
  ...entryShape,
  content: str,
  role: openEnum(["system", "user"]),
});

const schedule = obj({
  ...entryShape,
  cron: str,
  hasRun: bool,
  markdown: opt(str),
  timezone: opt(str),
});

const channelMethod = openEnum([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "WEBSOCKET",
]);

const channelRoute = obj({
  ...entryShape,
  adapterKind: opt(str),
  method: channelMethod,
  urlPath: str,
});

const sourceDescriptor = obj({
  backing: byKind({
    filesystem: moduleBacking,
    programmatic: moduleBacking,
    resource: obj({ kind: lit("resource"), sourcePath: str }),
  }),
  form: openEnum(["derived", "direct"]),
  layer: openEnum(["framework-default", "extension-package", "extension-override", "application"]),
  logicalPath: str,
  owner,
  sourceId: str,
});

const shadowedChannelRoute = obj({
  method: channelMethod,
  source: sourceDescriptor,
  urlPath: str,
  winnerSourceId: str,
});

const connection = obj({
  ...sourceShape,
  connectionName: str,
  description: str,
  hasApproval: bool,
  hasAuthorization: bool,
  hasHeaders: bool,
  protocol: str,
  toolFilter: opt(any),
  url: str,
});

const hook = obj({ ...sourceShape, eventNames: arr(str), slug: str });
const memory = obj({ ...sourceShape, description: opt(str), slot: str });
const sandbox = obj({
  ...sourceShape,
  environmentExportName: opt(str),
  provider: opt(str),
  revisionHash: str,
});

const subagent = obj({
  ...entryShape,
  configResolver: opt(dynamicResolver),
  description: opt(str),
  entryPath: str,
  nodeId: str,
  parentNodeId: str,
  rootPath: str,
  summary: obj({
    channels: num,
    connections: num,
    hooks: num,
    instructions: num,
    memories: num,
    schedules: num,
    skills: num,
    tools: num,
  }),
});

const remoteAgent = obj({
  ...entryShape,
  description: str,
  nodeId: str,
  parentNodeId: str,
  url: opt(str),
});

const kernelEffect = obj({
  action: opt(openEnum(["subagent-call", "workflow-tool-call"])),
  audience: arr(openEnum(["root-session"])),
  kind: openEnum(["dispatch", "provider-tool"]),
  sourceId: str,
});

const compositionDiagnostic = obj({
  kind: openEnum(["disabled", "shadowed"]),
  logicalPath: str,
  owner,
  sourceId: str,
  winnerSourceId: opt(str),
});

const agentInfoParser = obj<AgentInfoResult>({
  agent: obj({
    agentRoot: str,
    appRoot: str,
    config: obj({ ...sourceShape, binding }),
    description: opt(str),
    model: agentModel,
    name: str,
    nodeId: str,
    outputSchema: opt(any),
  }),
  capabilities: obj({ devRoutes: bool }),
  channels: obj({ routes: arr(channelRoute), shadowed: arr(shadowedChannelRoute) }),
  composition: obj({
    disabled: arr(compositionDiagnostic),
    shadowed: arr(compositionDiagnostic),
  }),
  connections: arr(connection),
  diagnostics: obj({ discoveryErrors: num, discoveryWarnings: num }),
  hooks: arr(hook),
  instructions: obj({ dynamic: arr(dynamicResolver), static: arr(instructions) }),
  instrumentation: opt(source),
  kernelEffects: arr(kernelEffect),
  kind: lit("eve-agent-info"),
  memories: arr(memory),
  mode: openEnum(["development", "production"]),
  remoteAgents: obj({ entries: arr(remoteAgent), total: num }),
  sandbox,
  schedules: arr(schedule),
  skills: obj({ dynamic: arr(dynamicResolver), static: arr(skill) }),
  subagents: obj({ local: arr(subagent), total: num }),
  tools: obj({ dynamic: arr(dynamicResolver), static: arr(tool) }),
  version: lit(AGENT_INFO_VERSION),
  workspace: obj({ resourceRoot: any, rootEntries: arr(str) }),
});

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
      if (seen.has(key)) addIssue(ctx, [...path, index], `Duplicate public identity "${key}".`);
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
  const parsed = agentInfoParser(payload, ctx, []);
  if (parsed === FAIL || parsed === ABSENT || ctx.issues.length > 0) {
    return { success: false, issues: ctx.issues };
  }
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
