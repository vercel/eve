import { combineApproval } from "#approval/agent.js";
import { createRuntimeAdapterRegistry } from "#channel/registry.js";
import type { RelayedInteractionEvent, SessionAuthContext } from "#channel/types.js";
import type { ResolvedRuntimeRemoteAgentNode } from "#compiler/types.js";
import { mergeCoreHost, type WorkflowRunsPort } from "#context/core-host.js";
import { SessionIdKey } from "#context/keys.js";
import { dynamicEntriesOf } from "#definitions/cached-slot.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import type { DurableDynamicSubagentSelection } from "#execution/agent-sessions/target.js";
import type { AgentSessionModelSelection } from "#tools/workflow-definition.js";
import {
  assertDynamicSubagentConfigSelected,
  type DynamicSubagentAgentConfig,
} from "#subagents/dynamic-agent-config.js";
import type { RemoteAgentCredentials } from "#subagents/dynamic-remote-agent-config.js";
import { registerHost } from "#execution/hosts.js";
import {
  holdSessionAgent,
  type SessionAgent,
  type SessionAgentReference,
} from "#execution/session/session-agent.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import type { AuthorizationCallbackInput } from "#harness/types.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import { EVE_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import type { SandboxState } from "#sandbox/state.js";
import type { RemoteAgentDefinition } from "#shared/remote-agent.js";
import type { SessionParent } from "#shared/session-types.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { addTokenUsage } from "#shared/token-usage-math.js";
import { rootSessionIdOf } from "#execution/core/sessions-port.js";
import type { InProcessToolStubHost } from "#tool-stubs/in-process-host.js";
import { STUB_CONTEXT_KEY, type StubScope } from "#tool-stubs/types.js";
import type { RuntimeAgentDefinition } from "./blueprint.js";
import { createActorChannelHost, createRuntimeChannelRegistry } from "./channel-dispatch.js";
import { createEmbeddedRuntime } from "./channel-route.js";
import { createRuntimeWithInit } from "./create-runtime.js";
import { memory } from "./fenced-strategy.js";
import {
  getRuntimeBackend,
  registerLoadedAgent,
  registerRuntimeBackend,
  unwrapAgent,
  type RuntimeBackend,
} from "./internal.js";
import { buildDynamicSubagentDefinition, toServerCoreAgentInput } from "./lower-agent-config.js";
import { extractSessionIdFromAuthHookToken, handleRuntimeOAuthCallback } from "./oauth-callback.js";
import {
  ActiveNodeResourcesKey,
  createRuntimeStepLifecycle,
  type InlineNodeResources,
} from "./step-lifecycle.js";
import type { AgentOptions, AgentResolver, EveRuntime, RuntimeAgentInput } from "./types.js";
import { createInProcessWorkflowRunsPort } from "./workflow-host.js";

const PARENT_SANDBOX_SYMBOL = Symbol.for("eve.sandbox-parent-definition");
const MAX_RESOLVED_SESSIONS = 2048;

export interface InternalServerAgentOptions {
  readonly agentNodeId?: string;
  readonly channelAliases?: Map<string, string>;
  readonly nonOwning?: boolean;
  readonly onChildSession?: (
    sessionId: string,
    auth: SessionAuthContext | null,
  ) => Promise<void> | void;
  readonly parentSandboxMap?: Map<
    string,
    { readonly parentSessionId: string; readonly parentSandboxState?: SandboxState }
  >;
  readonly parentSessionMap?: Map<string, SessionParent>;
  readonly toolStubs?: InProcessToolStubHost;
  readonly workflowRuns?: boolean;
}

/**
 * Creates an embedded eve agent backed by the chosen persistence strategy (`memory()`,
 * `indexedDb()`, `kv()`, or `vercel()`).
 *
 * Automatically threads eve's server core host (OTel tracing, semantic error rules,
 * `web_search` provider resolution, and approval responder auth).
 */
export function createAgent(
  input: RuntimeAgentInput | AgentResolver,
  options: AgentOptions = {},
): EveRuntime {
  return createServerAgent(input, options);
}

export function createServerAgent(
  input: RuntimeAgentInput | AgentResolver,
  options: AgentOptions = {},
  internalOptions: InternalServerAgentOptions = {},
): EveRuntime {
  const workflowRuns = internalOptions.workflowRuns === true;
  const sharedStorage = options.storage ?? memory();
  const effectiveOptions: AgentOptions = { ...options, storage: sharedStorage };
  const parentSandboxMap =
    internalOptions.parentSandboxMap ??
    new Map<
      string,
      { readonly parentSessionId: string; readonly parentSandboxState?: SandboxState }
    >();
  const parentSessionMap = internalOptions.parentSessionMap ?? new Map<string, SessionParent>();
  const childRootSessionMap = new Map<string, string>();
  const dynamicLocalSubagentsByParent = new Map<
    string,
    Readonly<Record<string, DynamicSubagentAgentConfig>>
  >();
  let backend!: RuntimeBackend;
  let baseRuntime!: EveRuntime;
  type RootSource = {
    readonly appRoot: string | undefined;
    readonly config: RuntimeAgentDefinition;
    readonly resolveModel: typeof resolveRuntimeModelReference | undefined;
  };
  const unwrapRootSource = (raw: RuntimeAgentInput): RootSource => {
    const resolved = unwrapAgent(raw);
    return "model" in resolved
      ? { appRoot: undefined, config: resolved, resolveModel: undefined }
      : { appRoot: resolved.appRoot, config: resolved.config, resolveModel: resolved.resolveModel };
  };
  const resolvedBySession = new Map<string, RootSource>();
  const heldAgentRefs = new WeakMap<InlineNodeResources, SessionAgentReference>();
  const heldAgentReleases: Array<() => void> = [];
  type RuntimeAgentRef = Extract<SessionAgentReference, { readonly kind: "runtime" }>;
  interface SessionHeldAgents {
    readonly byResources: WeakMap<InlineNodeResources, RuntimeAgentRef>;
    fallback?: RuntimeAgentRef;
    readonly ids: Set<string>;
  }
  interface HeldResourceEntry {
    readonly id: string;
    readonly release: () => void;
    readonly resources: InlineNodeResources | undefined;
    readonly rootKey: string;
  }
  const heldAgentBySession = new Map<string, SessionHeldAgents>();
  const heldResourceEntries = new Map<string, HeldResourceEntry>();
  let fallbackHeldAgentRef: SessionAgentReference | undefined;
  const normalizeRootKey = (sessionId: string): string =>
    parentSessionMap.get(sessionId)?.rootSessionId ??
    childRootSessionMap.get(sessionId) ??
    rootSessionIdOf(sessionId) ??
    sessionId;
  const evictHeldResourceEntry = (id: string): void => {
    const entry = heldResourceEntries.get(id);
    if (entry === undefined) return;
    heldResourceEntries.delete(id);
    const bucket = heldAgentBySession.get(entry.rootKey);
    if (bucket !== undefined) {
      bucket.ids.delete(id);
      if (entry.resources !== undefined) {
        bucket.byResources.delete(entry.resources);
      } else if (bucket.fallback?.id === id) {
        bucket.fallback = undefined;
      }
      if (bucket.ids.size === 0) heldAgentBySession.delete(entry.rootKey);
    }
    entry.release();
  };
  const releaseSessionHeldAgent = (sessionId: string): void => {
    const key = normalizeRootKey(sessionId);
    const bucket = heldAgentBySession.get(key);
    if (bucket !== undefined) {
      for (const id of Array.from(bucket.ids)) evictHeldResourceEntry(id);
      heldAgentBySession.delete(key);
    }
  };
  const recordResolvedSource = (sessionId: string, raw: RuntimeAgentInput): RootSource => {
    const key = normalizeRootKey(sessionId);
    const source = unwrapRootSource(raw);
    if (resolvedBySession.size >= MAX_RESOLVED_SESSIONS && !resolvedBySession.has(key)) {
      const oldest = resolvedBySession.keys().next().value;
      if (oldest !== undefined) {
        resolvedBySession.delete(oldest);
        releaseSessionHeldAgent(oldest);
        dynamicLocalSubagentsByParent.delete(oldest);
      }
    }
    resolvedBySession.set(key, source);
    return source;
  };
  const effectiveInput: RuntimeAgentInput | AgentResolver =
    typeof input === "function"
      ? async (sessionId: string) => {
          const key = normalizeRootKey(sessionId);
          const resolved = await input(key);
          recordResolvedSource(key, resolved);
          return resolved;
        }
      : input;
  const resolveRootSource = (sessionId?: string): RootSource | undefined => {
    if (typeof input !== "function") return unwrapRootSource(input);
    if (sessionId === undefined) return undefined;
    return resolvedBySession.get(normalizeRootKey(sessionId));
  };
  const resolveRootSourceAsync = async (sessionId?: string): Promise<RootSource | undefined> => {
    if (typeof input !== "function") return unwrapRootSource(input);
    if (sessionId === undefined) return undefined;
    const key = normalizeRootKey(sessionId);
    const cached = resolvedBySession.get(key);
    if (cached !== undefined) return cached;
    return recordResolvedSource(key, await input(key));
  };
  const lifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl: effectiveOptions.callbackBaseUrl,
    defaultZeroRetention: workflowRuns,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      await backend.deliverAuthorizationCallback?.(sessionId, callback);
    },
    endSession: async (sessionId) => {
      await baseRuntime.session(sessionId).end();
    },
    onSessionEnd: (sessionId) => {
      dynamicLocalSubagentsByParent.delete(sessionId);
      if (typeof input === "function") {
        const rootKey = normalizeRootKey(sessionId);
        if (rootKey === sessionId) {
          resolvedBySession.delete(rootKey);
          releaseSessionHeldAgent(rootKey);
        }
      }
    },
    parentSandboxFor: (sessionId) => parentSandboxMap.get(sessionId),
    parentSessionFor: (sessionId) => parentSessionMap.get(sessionId),
    retention: (sessionId) =>
      resolveRootSource(sessionId)?.config.experimental?.workflow?.retention,
    sessionTimeoutMs: (sessionId) => resolveRootSource(sessionId)?.config.limits?.sessionTimeoutMs,
    ...(internalOptions.toolStubs !== undefined && { toolStubs: internalOptions.toolStubs }),
  });
  let workflowRunsHandle:
    | Promise<{ readonly port: WorkflowRunsPort; close(): Promise<void> }>
    | undefined;
  const buildHeldAgentEntry = (
    resources: InlineNodeResources | undefined,
    sessionId?: string,
  ): { readonly reference: RuntimeAgentRef; readonly release: () => void } => {
    const id = `server-agent:${crypto.randomUUID()}`;
    const reference: RuntimeAgentRef = { id, kind: "runtime" };
    const heldAgent: SessionAgent = {
      adapters: createRuntimeAdapterRegistry({ channels: resources?.channels ?? [] }),
      ...(resources?.channels !== undefined && { channels: () => resources.channels! }),
      connections: () => resources?.connections?.(),
      delegates: () => ({}),
      harness: async () => {
        throw new Error("In-process step SessionAgent does not expose harness().");
      },
      id: resources?.agentId ?? resolveRootSource(sessionId)?.config.name ?? "agent",
      ...(resources?.agentName !== undefined && { name: resources.agentName }),
      ...((resources?.nodeId ?? internalOptions.agentNodeId) !== undefined && {
        nodeId: resources?.nodeId ?? internalOptions.agentNodeId,
      }),
      reference,
      revision: async () => "runtime",
      roster: () => {
        throw new Error("In-process step SessionAgent does not expose roster().");
      },
      sandbox: async () => (await resources?.sandbox?.()) ?? undefined,
      settings: {},
    };
    return { reference, release: holdSessionAgent(heldAgent) };
  };
  const ensureHeldAgentReference = (sessionId?: string): SessionAgentReference | undefined => {
    const resources =
      (sessionId !== undefined
        ? lifecycle.activeContextFor(sessionId)?.get(ActiveNodeResourcesKey)
        : undefined) ??
      (sessionId !== undefined ? lifecycle.nodeResourcesFor(sessionId) : undefined) ??
      (typeof input !== "function" ? lifecycle.nodeResources() : undefined);
    if (typeof input === "function" && sessionId !== undefined) {
      const key = normalizeRootKey(sessionId);
      let bucket = heldAgentBySession.get(key);
      if (bucket === undefined) {
        if (heldAgentBySession.size >= MAX_RESOLVED_SESSIONS) {
          const oldest = heldAgentBySession.keys().next().value;
          if (oldest !== undefined) releaseSessionHeldAgent(oldest);
        }
        bucket = { byResources: new WeakMap(), ids: new Set() };
        heldAgentBySession.set(key, bucket);
      }
      if (resources !== undefined) {
        const cached = bucket.byResources.get(resources);
        if (cached !== undefined) return cached;
      } else if (bucket.fallback !== undefined) {
        return bucket.fallback;
      }
      while (heldResourceEntries.size >= MAX_RESOLVED_SESSIONS) {
        const oldestId = heldResourceEntries.keys().next().value;
        if (oldestId === undefined) break;
        evictHeldResourceEntry(oldestId);
      }
      if (!heldAgentBySession.has(key)) {
        heldAgentBySession.set(key, bucket);
      }
      const created = buildHeldAgentEntry(resources, sessionId);
      const id = created.reference.id;
      heldResourceEntries.set(id, {
        id,
        release: created.release,
        resources,
        rootKey: key,
      });
      bucket.ids.add(id);
      if (resources !== undefined) {
        bucket.byResources.set(resources, created.reference);
      } else {
        bucket.fallback = created.reference;
      }
      return created.reference;
    }
    if (resources !== undefined) {
      const cached = heldAgentRefs.get(resources);
      if (cached !== undefined) return cached;
      const created = buildHeldAgentEntry(resources, sessionId);
      heldAgentReleases.push(created.release);
      heldAgentRefs.set(resources, created.reference);
      return created.reference;
    }
    if (fallbackHeldAgentRef === undefined) {
      const created = buildHeldAgentEntry(undefined, sessionId);
      heldAgentReleases.push(created.release);
      fallbackHeldAgentRef = created.reference;
    }
    return fallbackHeldAgentRef;
  };
  const childRuntimes = new Map<string, EveRuntime>();
  const childSessionRuntime = new Map<string, EveRuntime>();
  const resolverChildMeta = new Map<
    string,
    { readonly key: string; readonly runtime: EveRuntime }
  >();
  const resolverRuntimeRefs = new Map<string, number>();

  type RemoteAgentEntry = Pick<
    ResolvedRuntimeRemoteAgentNode,
    "auth" | "description" | "forwardPrincipal" | "headers" | "name" | "path" | "resolveUrl" | "url"
  >;
  const captureCurrentDynamicRemotes = (
    sessionId?: string,
  ): Readonly<Record<string, RemoteAgentEntry>> => {
    const als = sessionId !== undefined ? lifecycle.activeContextFor(sessionId) : undefined;
    if (als === undefined) return {};
    const out: Record<string, RemoteAgentEntry> = {};
    const locals: Record<string, DynamicSubagentAgentConfig> = {};
    for (const { live, slot } of dynamicEntriesOf(als, "subagent")) {
      const selection = slot.value as DurableDynamicSubagentSelection | null;
      if (selection === null) continue;
      if (selection.kind === "subagent") {
        locals[selection.prepared.name] = selection.agentConfig;
        continue;
      }
      if (selection.kind !== "remote") continue;
      const creds = live as RemoteAgentCredentials | undefined;
      const remote = selection.remoteAgent;
      out[selection.prepared.name] = {
        ...(creds?.auth !== undefined && { auth: creds.auth }),
        description: remote.description,
        ...(remote.forwardPrincipal !== undefined && {
          forwardPrincipal: remote.forwardPrincipal,
        }),
        ...(creds?.headers !== undefined && { headers: creds.headers }),
        name: selection.prepared.name,
        path: remote.path ?? EVE_SESSION_ROUTE_PATH,
        url: remote.url,
      };
    }
    const parentId = als.get(SessionIdKey);
    if (parentId !== undefined) {
      if (Object.keys(locals).length === 0) {
        dynamicLocalSubagentsByParent.delete(parentId);
      } else {
        if (
          dynamicLocalSubagentsByParent.size >= MAX_RESOLVED_SESSIONS &&
          !dynamicLocalSubagentsByParent.has(parentId)
        ) {
          const oldest = dynamicLocalSubagentsByParent.keys().next().value;
          if (oldest !== undefined) dynamicLocalSubagentsByParent.delete(oldest);
        }
        dynamicLocalSubagentsByParent.set(parentId, locals);
      }
    }
    return out;
  };

  const extractRemoteAgents = (
    root: RootSource | undefined,
  ): Readonly<
    Record<
      string,
      Pick<
        ResolvedRuntimeRemoteAgentNode,
        | "auth"
        | "description"
        | "forwardPrincipal"
        | "headers"
        | "name"
        | "path"
        | "resolveUrl"
        | "url"
      >
    >
  > => {
    const out: Record<
      string,
      Pick<
        ResolvedRuntimeRemoteAgentNode,
        | "auth"
        | "description"
        | "forwardPrincipal"
        | "headers"
        | "name"
        | "path"
        | "resolveUrl"
        | "url"
      >
    > = {};
    if (root?.config.subagents === undefined) return out;
    for (const [subName, subDef] of Object.entries(root.config.subagents)) {
      if (
        typeof subDef === "object" &&
        subDef !== null &&
        "kind" in subDef &&
        subDef.kind === "remote"
      ) {
        const remote = subDef as RemoteAgentDefinition;
        out[subName] = {
          ...(remote.auth !== undefined && { auth: remote.auth }),
          description: remote.description,
          ...(remote.forwardPrincipal !== undefined && {
            forwardPrincipal: remote.forwardPrincipal,
          }),
          ...(remote.headers !== undefined && { headers: remote.headers }),
          name: subName,
          path: remote.path ?? EVE_SESSION_ROUTE_PATH,
          ...(typeof remote.url === "function" && { resolveUrl: remote.url }),
          url: typeof remote.url === "string" ? remote.url : "",
        };
      }
    }
    return out;
  };

  const extractStaticAgents = (
    root: RootSource | undefined,
  ): Readonly<Record<string, { readonly description: string }>> => {
    const out: Record<string, { readonly description: string }> = {};
    if (root === undefined) {
      out.agent = { description: "Delegate a task to a copy of this agent." };
      return out;
    }
    const def = root.config;
    out.agent = {
      description:
        typeof def.description === "string" && def.description.trim().length > 0
          ? def.description
          : "Delegate a task to a copy of this agent.",
    };
    if (def.subagents !== undefined) {
      for (const [subName, subDef] of Object.entries(def.subagents)) {
        const desc =
          typeof subDef === "object" &&
          subDef !== null &&
          "description" in subDef &&
          typeof subDef.description === "string"
            ? subDef.description
            : `Delegate to ${subName}.`;
        out[subName] = { description: desc };
      }
    }
    return out;
  };

  const resolveDynamicLocalSubagent = (
    targetName: string,
    parentSessionId?: string,
  ): DynamicSubagentAgentConfig | undefined => {
    if (parentSessionId !== undefined) {
      const captured = dynamicLocalSubagentsByParent.get(parentSessionId)?.[targetName];
      if (captured !== undefined) return captured;
    }
    const als =
      parentSessionId !== undefined ? lifecycle.activeContextFor(parentSessionId) : undefined;
    if (als === undefined) return undefined;
    for (const { slot } of dynamicEntriesOf(als, "subagent")) {
      const selection = slot.value as DurableDynamicSubagentSelection | null;
      if (selection?.kind === "subagent" && selection.prepared.name === targetName) {
        return selection.agentConfig;
      }
    }
    return undefined;
  };

  const runtimeForAgentTarget = async (
    name: string | undefined,
    modelOverride?: AgentSessionModelSelection,
    parentSessionId?: string,
  ): Promise<{
    readonly ephemeral?: boolean;
    readonly key?: string;
    readonly runtime: EveRuntime;
  }> => {
    const hasOverrides = modelOverride !== undefined;
    if ((name === undefined || name === "agent") && !hasOverrides) {
      return { runtime: baseRuntime };
    }
    const root = await resolveRootSourceAsync(parentSessionId);
    if (root === undefined) {
      if (name === undefined || name === "agent") return { runtime: baseRuntime };
      throw new Error(`Unknown subagent "${name}".`);
    }
    const targetName = name ?? "agent";
    const subEntry = targetName === "agent" ? undefined : root.config.subagents?.[targetName];
    const isDynamicLocal = subEntry !== undefined && isDynamicSentinel(subEntry);
    const dynamicConfig = isDynamicLocal
      ? resolveDynamicLocalSubagent(targetName, parentSessionId)
      : undefined;
    if (isDynamicLocal) {
      assertDynamicSubagentConfigSelected(true, dynamicConfig);
    }
    const normalizedParent = parentSessionId !== undefined ? normalizeRootKey(parentSessionId) : "";
    const dynamicKeySuffix = dynamicConfig !== undefined ? `:${JSON.stringify(dynamicConfig)}` : "";
    const key =
      typeof input === "function"
        ? `${normalizedParent}:${targetName}:${JSON.stringify(modelOverride ?? null)}${dynamicKeySuffix}`
        : `${targetName}:${JSON.stringify(modelOverride ?? null)}${dynamicKeySuffix}`;
    const ephemeral = typeof input === "function" || dynamicConfig !== undefined;
    const cached = childRuntimes.get(key);
    if (cached !== undefined) return { ephemeral, key, runtime: cached };

    let targetDef: RuntimeAgentDefinition;
    if (targetName === "agent") {
      targetDef = root.config;
    } else {
      if (subEntry === undefined || typeof subEntry !== "object" || subEntry === null) {
        throw new Error(`Unknown subagent "${targetName}".`);
      }
      const rawSub: Partial<RuntimeAgentDefinition> =
        dynamicConfig !== undefined
          ? (buildDynamicSubagentDefinition(
              root.config,
              targetName,
              dynamicConfig,
              combineApproval(root.config.approval, undefined),
            ) as Partial<RuntimeAgentDefinition>)
          : (subEntry as Partial<RuntimeAgentDefinition>);
      const effectiveApproval = combineApproval(root.config.approval, rawSub.approval);
      const usesParentSandbox =
        rawSub.sandbox === undefined ||
        (typeof rawSub.sandbox === "function" &&
          Reflect.get(rawSub.sandbox, PARENT_SANDBOX_SYMBOL) === true);
      targetDef = {
        ...rawSub,
        ...(effectiveApproval !== undefined && { approval: effectiveApproval }),
        model: rawSub.model ?? root.config.model,
        ...(rawSub.modelContextWindowTokens === undefined &&
          root.config.modelContextWindowTokens !== undefined && {
            modelContextWindowTokens: root.config.modelContextWindowTokens,
          }),
        ...(rawSub.limits?.sessionUsage === undefined &&
          root.config.limits?.sessionUsage !== undefined && {
            limits: { ...rawSub.limits, sessionUsage: root.config.limits.sessionUsage },
          }),
        ...(usesParentSandbox &&
          root.config.sandbox !== undefined && { sandbox: root.config.sandbox }),
      } as RuntimeAgentDefinition;
    }
    const configured = {
      ...targetDef,
      ...(modelOverride !== undefined &&
        (typeof modelOverride === "string"
          ? { model: modelOverride }
          : {
              model: modelOverride.model,
              ...(modelOverride.modelContextWindowTokens !== undefined && {
                modelContextWindowTokens: modelOverride.modelContextWindowTokens,
              }),
              ...(modelOverride.modelOptions !== undefined && {
                modelOptions: modelOverride.modelOptions,
              }),
              ...(modelOverride.reasoning !== undefined && {
                reasoning: modelOverride.reasoning,
              }),
            })),
    } as RuntimeAgentDefinition;
    const childInput: RuntimeAgentInput =
      root.appRoot !== undefined || root.resolveModel !== undefined
        ? registerLoadedAgent({
            ...(root.appRoot !== undefined && { appRoot: root.appRoot }),
            config: configured,
            id: targetName,
            name: targetName,
            resolveModel: root.resolveModel ?? resolveRuntimeModelReference,
          })
        : configured;
    const childRuntime = createServerAgent(
      childInput,
      {
        ...(effectiveOptions.callbackBaseUrl !== undefined && {
          callbackBaseUrl: effectiveOptions.callbackBaseUrl,
        }),
        ...(effectiveOptions.resolveModel !== undefined && {
          resolveModel: effectiveOptions.resolveModel,
        }),
        storage: sharedStorage,
      },
      {
        agentNodeId: targetName === "agent" ? "root" : `subagents/${targetName}`,
        ...(internalOptions.channelAliases !== undefined && {
          channelAliases: internalOptions.channelAliases,
        }),
        nonOwning: true,
        ...(internalOptions.onChildSession !== undefined && {
          onChildSession: internalOptions.onChildSession,
        }),
        parentSandboxMap,
        parentSessionMap,
        toolStubs: lifecycle.toolStubs,
        workflowRuns,
      },
    );
    childRuntimes.set(key, childRuntime);
    return { ephemeral, key, runtime: childRuntime };
  };

  const collectChildTurnResult = async (
    sessionId: string,
    delivery: Awaited<ReturnType<ReturnType<EveRuntime["session"]>["send"]>>,
  ) => {
    const result = await delivery.result();
    const byId = new Map(result.interactions.map((item) => [item.interactionId, item]));
    const events: RelayedInteractionEvent[] = [];
    let lastLine = -1;
    let usage: TokenUsage = {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    for await (const event of delivery.stream()) {
      if (event.meta.position.line > lastLine) lastLine = event.meta.position.line;
      if (event.type === "usage.recorded") {
        usage = addTokenUsage(usage, event.data.usage);
      } else if (result.status === "awaiting-input" && event.type === "interaction.opened") {
        const item = byId.get(event.data.interactionId);
        if (item !== undefined) {
          events.push({
            ...event,
            data: {
              ...event.data,
              origin: event.data.origin ?? {
                ...(item.call !== undefined && { call: item.call }),
                interactionId: event.data.interactionId,
                sessionId,
              },
            },
          });
        }
      }
    }
    return {
      data: result.data,
      error: result.error,
      ...(result.status === "awaiting-input" && { interactions: events }),
      nextStreamIndex: lastLine + 1,
      reply: result.reply,
      status: result.status,
      usage,
    };
  };

  const waitForChildTurnResume = async (sessionId: string, startIndex: number) => {
    const rt = childSessionRuntime.get(sessionId) ?? baseRuntime;
    const openedById = new Map<string, RelayedInteractionEvent>();
    const textByPartId = new Map<string, string>();
    let structuredData: unknown;
    let lastLine = startIndex - 1;
    let usage: TokenUsage = {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    for await (const event of rt.session(sessionId).stream({ follow: true, startIndex })) {
      if (event.meta.position.line > lastLine) lastLine = event.meta.position.line;
      if (event.type === "usage.recorded") {
        usage = addTokenUsage(usage, event.data.usage);
      } else if (event.type === "content.completed") {
        if (typeof event.data.value === "string") {
          textByPartId.set(event.data.partId, event.data.value);
        } else if (event.data.kind === "data") {
          structuredData = event.data.value;
        }
      } else if (event.type === "interaction.opened") {
        openedById.set(event.data.interactionId, {
          ...event,
          data: {
            ...event.data,
            origin: event.data.origin ?? {
              interactionId: event.data.interactionId,
              sessionId,
            },
          },
        });
      } else if (event.type === "interaction.settled") {
        openedById.delete(event.data.interactionId);
      } else if (event.type === "turn.paused") {
        const interactions = event.data.awaiting
          .map((item) => openedById.get(item.interactionId))
          .filter((item): item is RelayedInteractionEvent => item !== undefined);
        if (interactions.length > 0) {
          return {
            interactions,
            nextStreamIndex: lastLine + 1,
            status: "awaiting-input",
            usage,
          };
        }
      } else if (event.type === "turn.settled") {
        const replyParts = (event.data.reply ?? [])
          .map((partId) => textByPartId.get(partId) ?? "")
          .filter((text) => text.length > 0);
        return {
          ...(structuredData !== undefined && { data: structuredData }),
          ...(event.data.error !== undefined && { error: event.data.error }),
          nextStreamIndex: lastLine + 1,
          ...(replyParts.length > 0 && { reply: replyParts.join("\n") }),
          status: event.data.outcome,
          usage,
        };
      } else if (event.type === "session.ended") {
        return {
          nextStreamIndex: lastLine + 1,
          status: "cancelled",
          usage,
        };
      }
    }
    return {
      nextStreamIndex: lastLine + 1,
      status: "cancelled",
      usage,
    };
  };

  const usesParentSandboxFor = async (
    name: string | undefined,
    parentSessionId?: string,
  ): Promise<boolean> => {
    if (name === undefined || name === "agent") return false;
    const subEntry = (await resolveRootSourceAsync(parentSessionId))?.config.subagents?.[name];
    if (typeof subEntry !== "object" || subEntry === null || !("sandbox" in subEntry)) return false;
    const sandbox = (subEntry as Partial<RuntimeAgentDefinition>).sandbox;
    return typeof sandbox === "function" && Reflect.get(sandbox, PARENT_SANDBOX_SYMBOL) === true;
  };

  const ensureWorkflowRuns = () => {
    workflowRunsHandle ??= createInProcessWorkflowRunsPort({
      agentRuntime: {
        agentNodeId: internalOptions.agentNodeId,
        agentReference: ensureHeldAgentReference,
        agents: extractStaticAgents(resolveRootSource()),
        ...(typeof input === "function" && {
          agentsFor: async (sessionId) =>
            extractStaticAgents(await resolveRootSourceAsync(sessionId)),
          remoteAgentsFor: async (sessionId) =>
            extractRemoteAgents(await resolveRootSourceAsync(sessionId)),
        }),
        callbackBaseUrl: () => effectiveOptions.callbackBaseUrl,
        captureDynamicRemotes: captureCurrentDynamicRemotes,
        ...(internalOptions.agentNodeId !== undefined && { delegated: true }),
        readSandboxState: async (sessionId) => {
          const rec = await backend.readRecord(sessionId);
          return rec?.harnessState?.["eve.runtime.sandboxState"] as SandboxState | undefined;
        },
        readToolStubs: async (sessionId) => {
          const rec = await backend.readRecord(sessionId);
          return rec?.harnessState?.[STUB_CONTEXT_KEY] as StubScope | undefined;
        },
        remoteAgents: extractRemoteAgents(resolveRootSource()),
        rootSessionIdFor: (sessionId) =>
          parentSessionMap.get(sessionId)?.rootSessionId ?? rootSessionIdOf(sessionId) ?? sessionId,
        toolStubsHost: lifecycle.toolStubs,
        cancel: async (id) => {
          const rt = childSessionRuntime.get(id) ?? baseRuntime;
          await rt.session(id).cancel();
        },
        end: async (id) => {
          const rt = childSessionRuntime.get(id) ?? baseRuntime;
          const resolverMeta = resolverChildMeta.get(id);
          resolverChildMeta.delete(id);
          childSessionRuntime.delete(id);
          childRootSessionMap.delete(id);
          parentSandboxMap.delete(id);
          parentSessionMap.delete(id);
          try {
            await rt.session(id).end();
          } finally {
            if (resolverMeta !== undefined) {
              const remaining = (resolverRuntimeRefs.get(resolverMeta.key) ?? 1) - 1;
              if (remaining <= 0) {
                resolverRuntimeRefs.delete(resolverMeta.key);
                if (childRuntimes.get(resolverMeta.key) === resolverMeta.runtime) {
                  childRuntimes.delete(resolverMeta.key);
                }
                await resolverMeta.runtime.close().catch(() => {});
              } else {
                resolverRuntimeRefs.set(resolverMeta.key, remaining);
              }
            }
          }
        },
        respond: async (id, answers, respondOptions) => {
          const rt = childSessionRuntime.get(id) ?? baseRuntime;
          const delivery = await rt.session(id).respond(answers, {
            ...(respondOptions?.auth !== undefined && { auth: respondOptions.auth }),
          });
          return await collectChildTurnResult(id, delivery);
        },
        waitForResume: (id, startIndex) => waitForChildTurnResume(id, startIndex),
        send: async (id, message, sendOptions) => {
          const isNewChild = !childSessionRuntime.has(id);
          const parentSessionId = sendOptions?.parentSessionId ?? sendOptions?.parent?.sessionId;
          if (sendOptions?.parent !== undefined) {
            parentSessionMap.set(id, sendOptions.parent);
          }
          if (parentSessionId !== undefined) {
            childRootSessionMap.set(
              id,
              sendOptions?.parent?.rootSessionId ?? normalizeRootKey(parentSessionId),
            );
          }
          let rt = childSessionRuntime.get(id);
          if (rt === undefined) {
            const resolved = await runtimeForAgentTarget(
              sendOptions?.name,
              sendOptions?.model,
              parentSessionId,
            );
            rt = resolved.runtime;
            childSessionRuntime.set(id, rt);
            if (resolved.ephemeral === true && resolved.key !== undefined) {
              resolverChildMeta.set(id, { key: resolved.key, runtime: rt });
              resolverRuntimeRefs.set(
                resolved.key,
                (resolverRuntimeRefs.get(resolved.key) ?? 0) + 1,
              );
            }
          }
          if (
            isNewChild &&
            sendOptions?.parentSandboxSessionId !== undefined &&
            (await usesParentSandboxFor(sendOptions.name, parentSessionId))
          ) {
            const parentRec = await backend.readRecord(sendOptions.parentSandboxSessionId);
            const parentSandboxState = parentRec?.harnessState?.["eve.runtime.sandboxState"] as
              | SandboxState
              | undefined;
            parentSandboxMap.set(id, {
              parentSessionId: sendOptions.parentSandboxSessionId,
              ...(parentSandboxState !== undefined && { parentSandboxState }),
            });
          }
          if (isNewChild) {
            await internalOptions.onChildSession?.(id, sendOptions?.auth ?? null);
          }
          const delivery =
            sendOptions?.toolStubs !== undefined ||
            sendOptions?.initiator !== undefined ||
            (sendOptions?.steeredBy !== undefined && sendOptions.steeredBy.length > 0)
              ? await getRuntimeBackend(rt).deliverStepInput(id, {
                  ...(sendOptions.auth !== undefined && { auth: sendOptions.auth }),
                  ...(sendOptions.initiator !== undefined && { initiator: sendOptions.initiator }),
                  message,
                  ...(sendOptions.outputSchema !== undefined && {
                    outputSchema: sendOptions.outputSchema,
                  }),
                  ...(sendOptions.steeredBy !== undefined &&
                    sendOptions.steeredBy.length > 0 && { steeredBy: sendOptions.steeredBy }),
                  ...(sendOptions.toolStubs !== undefined && { toolStubs: sendOptions.toolStubs }),
                })
              : await rt.session(id).send(message, {
                  ...(sendOptions?.auth !== undefined && { auth: sendOptions.auth }),
                  ...(sendOptions?.outputSchema !== undefined && {
                    outputSchema: sendOptions.outputSchema,
                  }),
                });
          return await collectChildTurnResult(id, delivery);
        },
      },
      onWake: async (sessionId, wake) => {
        await backend.deliverContinuationWake?.(sessionId, wake);
      },
    });
    return workflowRunsHandle;
  };
  const lazyWorkflowRuns: WorkflowRunsPort = {
    start: async (request) => (await ensureWorkflowRuns()).port.start(request),
    send: async (address, command) => (await ensureWorkflowRuns()).port.send(address, command),
    sendRemoteAnswer: async (address, input) =>
      (await ensureWorkflowRuns()).port.sendRemoteAnswer!(address, input),
    interrupt: async (address) => (await ensureWorkflowRuns()).port.interrupt(address),
    stop: async (targets, stop, opts) =>
      workflowRunsHandle === undefined
        ? undefined
        : (await workflowRunsHandle).port.stop(targets, stop, opts),
  };
  const channels =
    effectiveOptions.channels !== undefined
      ? createRuntimeChannelRegistry(effectiveOptions.channels, internalOptions.channelAliases)
      : undefined;
  const embeddedByChannel = new Map<string, ReturnType<typeof createEmbeddedRuntime>>();
  const channelHost =
    channels !== undefined
      ? createActorChannelHost(channels, {
          getRuntime: (targetChannelName) => {
            if (baseRuntime === undefined) return undefined;
            const cacheKey = targetChannelName ?? "";
            let cached = embeddedByChannel.get(cacheKey);
            if (cached === undefined) {
              cached = createEmbeddedRuntime(
                baseRuntime,
                targetChannelName !== undefined ? { channelName: targetChannelName } : undefined,
              );
              embeddedByChannel.set(cacheKey, cached);
            }
            return cached;
          },
        })
      : undefined;
  const base = createRuntimeWithInit(effectiveInput, effectiveOptions, {
    ...(channelHost !== undefined && { channelHost }),
    ...(channels !== undefined && { channels }),
    continuations: [workflowToolContinuationDriver],
    hostPorts: mergeCoreHost(createEveCoreHost(), {
      host: { stepLifecycle: lifecycle.port, workflowRuns: lazyWorkflowRuns },
    }),
    ...(internalOptions.nonOwning === true && { nonOwning: true }),
    shouldExpireOnEnd: (sessionId) => lifecycle.consumePendingExpiry(sessionId),
    toCoreAgent: (agent, name) => {
      const resolved = unwrapAgent(agent);
      if (!("model" in resolved)) {
        return toServerCoreAgentInput(
          resolved.config,
          resolved.name ?? name,
          lifecycle,
          internalOptions.agentNodeId,
          {
            appRoot: resolved.appRoot,
            resolveModel: resolved.resolveModel,
            ...(workflowRuns && { workflowRuns: true }),
          },
        );
      }
      return toServerCoreAgentInput(
        resolved,
        name,
        lifecycle,
        internalOptions.agentNodeId,
        workflowRuns ? { workflowRuns: true } : undefined,
      );
    },
  });
  const innerBackend = getRuntimeBackend(base);
  baseRuntime = base;
  backend = {
    ...innerBackend,
    handleAuthorizationCallback: (request, params, ctx) =>
      handleRuntimeOAuthCallback(request, params, innerBackend, ctx),
    setCallbackBaseUrl: (baseUrl, sessionId) => lifecycle.setCallbackBaseUrl(baseUrl, sessionId),
  };
  const unregisterHost = registerHost({
    cancelRun: () => undefined,
    async deliver(token, payload) {
      const sessionId = extractSessionIdFromAuthHookToken(token);
      if (
        sessionId === undefined ||
        childSessionRuntime.has(sessionId) ||
        innerBackend.hasPendingSignIn === undefined ||
        innerBackend.deliverAuthorizationCallback === undefined
      ) {
        return undefined;
      }
      const payloads =
        typeof payload === "object" &&
        payload !== null &&
        Array.isArray((payload as { readonly payloads?: unknown }).payloads)
          ? (payload as { readonly payloads: readonly unknown[] }).payloads
          : [];
      let delivered = false;
      for (const entry of payloads) {
        const cb =
          typeof entry === "object" && entry !== null
            ? (entry as { readonly authorizationCallback?: AuthorizationCallbackInput })
                .authorizationCallback
            : undefined;
        if (cb === undefined || typeof cb.attemptId !== "string") continue;
        if (!(await innerBackend.hasPendingSignIn(sessionId, cb.connectionName, cb.attemptId))) {
          continue;
        }
        await innerBackend.deliverAuthorizationCallback(sessionId, cb);
        delivered = true;
      }
      return delivered ? "delivered" : undefined;
    },
    runEnded: () => undefined,
  });
  const runtime: EveRuntime = {
    ...base,
    async close() {
      unregisterHost();
      try {
        if (workflowRunsHandle !== undefined) {
          await (await workflowRunsHandle).close();
        }
        await Promise.allSettled([...childRuntimes.values()].map((child) => child.close()));
        childRuntimes.clear();
        childSessionRuntime.clear();
        childRootSessionMap.clear();
        dynamicLocalSubagentsByParent.clear();
        resolverChildMeta.clear();
        resolverRuntimeRefs.clear();
        resolvedBySession.clear();
        if (internalOptions.parentSandboxMap === undefined) {
          parentSandboxMap.clear();
        }
        if (internalOptions.parentSessionMap === undefined) {
          parentSessionMap.clear();
        }
        await base.close();
      } finally {
        for (const id of Array.from(heldResourceEntries.keys())) {
          evictHeldResourceEntry(id);
        }
        heldAgentBySession.clear();
        for (const release of heldAgentReleases.splice(0)) release();
        fallbackHeldAgentRef = undefined;
        await lifecycle.close();
      }
    },
  };
  registerRuntimeBackend(runtime, backend);
  return runtime;
}
