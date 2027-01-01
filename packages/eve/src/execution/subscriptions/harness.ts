import { activeAlsContext } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import { ConnectionRegistryKey, ParentSessionKey } from "#context/keys.js";
import type { SearchableSource } from "#execution/catalog/directory-harness.js";
import { compareCodeUnits } from "#execution/catalog/rank.js";
import {
  candidatesToDirectoryResults,
  mayOwnNamespace,
  searchChannelEvents,
  searchConnectionEvents,
  SUBSCRIPTION_PREFIX,
  subscriptionName,
  type SearchCandidate,
  type SearchCandidateCollector,
  type UnavailableConnection,
} from "#execution/catalog/search.js";
import { commitAfterTurnCall, createStickyState } from "#execution/catalog/sticky-state.js";
import {
  SUBSCRIBE_INPUT_SCHEMA,
  subscribeToolSpec,
  subscriptionSources,
} from "#execution/catalog/subscription-tools.js";
import { FRAMEWORK_TOOL } from "#execution/core/tool-registration.js";
import type { Approval } from "#approval/definition.js";
import { appliedSession } from "#harness/session-machine/current.js";
import { approvalToolDirectoryOf } from "#harness/tools.js";
import type { HarnessSession } from "#harness/types.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import {
  STOP_SUBSCRIPTION_TOOL,
  stopSubscriptionEntry,
  SUBSCRIBE_TOOL,
  type SubscribeInput,
} from "#execution/subscriptions/tools.js";
import type { ResolvedChannelDefinition, ResolvedConnectionDefinition } from "#compiler/types.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import {
  defineHarness,
  EMPTY_TOOL_DIRECTORY,
  type Harness,
  type HarnessAnnouncementInput,
  type HarnessTool,
  type ToolDirectory,
  type ToolDirectoryNamespace,
} from "#shared/harness-definition.js";
import { defineTool, type ToolContext, type ToolExecuteOptions } from "#tools/definition.js";
import { defineJsonSchema } from "#tools/schema.js";

const DEFAULT_STICKY_STATE_KEY = "eve/subscriptions-offered";
const MAX_LISTED_SUBSCRIPTIONS = 20;

export interface SubscriptionAccessSnapshot {
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly registry?: ConnectionRegistry;
  readonly subagent: boolean;
}

export interface SubscriptionAccessOverrides {
  readonly allowedConnections?: ReadonlySet<string>;
  readonly subagent?: boolean;
}

export interface SubscriptionAccessConfig {
  readonly channels?: readonly ResolvedChannelDefinition[];
}

export function readSubscriptionAccessFromContext(
  config?: SubscriptionAccessConfig,
  ctx: ContextReader | undefined = activeAlsContext(),
  overrides?: SubscriptionAccessOverrides,
): SubscriptionAccessSnapshot {
  const registry = ctx?.get(ConnectionRegistryKey);
  const allConnections = registry?.getConnections() ?? [];
  const connections =
    overrides?.allowedConnections === undefined
      ? allConnections
      : allConnections.filter((c) => overrides.allowedConnections!.has(c.connectionName));
  const subagent =
    overrides?.subagent ??
    (ctx !== undefined &&
      (appliedSession<HarnessSession>(ctx)?.rootSessionId !== undefined ||
        ctx.get(ParentSessionKey) !== undefined));
  return {
    channels: config?.channels ?? [],
    connections,
    ...(registry !== undefined && { registry }),
    subagent,
  };
}

const defaultSubscriptionAccess = (
  overrides?: SubscriptionAccessOverrides,
): SubscriptionAccessSnapshot =>
  readSubscriptionAccessFromContext(undefined, activeAlsContext(), overrides);

function allowedConnectionsOf(
  namespaces?: readonly ToolDirectoryNamespace[],
  tools?: Readonly<Record<string, HarnessTool>>,
): ReadonlySet<string> {
  const allowed = new Set<string>();
  for (const ns of namespaces ?? []) {
    if (ns.kind === "connection") allowed.add(ns.name);
  }
  for (const tool of Object.values(tools ?? {})) {
    if (tool.source?.startsWith("connection:") === true) {
      allowed.add(tool.source.slice("connection:".length));
    }
  }
  return allowed;
}

export interface SubscriptionsHarnessOptions {
  readonly access?: (overrides?: SubscriptionAccessOverrides) => SubscriptionAccessSnapshot;
  readonly stickyStateKey?: string;
}

export interface SubscriptionsSearchSourceOptions {
  readonly access?: (overrides?: SubscriptionAccessOverrides) => SubscriptionAccessSnapshot;
}

const STOP_INPUT_SCHEMA = defineJsonSchema<{ readonly id: string }>({
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
  additionalProperties: false,
});

function toExecuteOptions(toolCtx: ToolContext): ToolExecuteOptions {
  const ctx = activeAlsContext();
  return {
    abortSignal: toolCtx.abortSignal,
    ...(toolCtx.approval !== undefined && { approval: { responder: toolCtx.approval.responder } }),
    ...(ctx !== undefined && { ctx }),
    messages: [...toolCtx.messages],
    toolCallId: toolCtx.callId,
  };
}

function hasAnySource(access: SubscriptionAccessSnapshot): boolean {
  const { channels, connections } = subscriptionSources(access);
  return channels.length > 0 || connections.length > 0;
}

function subscribableSourcesAnnouncement(
  access: SubscriptionAccessSnapshot,
): HarnessAnnouncementInput {
  const { channels, connections } = subscriptionSources(access);
  const names = [
    ...channels.map((c) => c.channelName),
    ...connections.map((c) => c.connectionName),
  ].sort(compareCodeUnits);
  const items = names.slice(0, MAX_LISTED_SUBSCRIPTIONS);
  const more = names.length > MAX_LISTED_SUBSCRIPTIONS;
  const value = JSON.stringify({ items, more });
  const initial = JSON.stringify({ items: [], more: false });
  return (req) =>
    Object.hasOwn(req.tools, SUBSCRIBE_TOOL)
      ? {
          initial,
          key: "subscriptions",
          render: () =>
            items.length === 0
              ? undefined
              : `Subscribable sources: ${[...items, ...(more ? ["and more"] : [])].join(", ")}. Find their events with ${SEARCH_TOOL_NAME} ("subscriptions__<source>__") before calling ${SUBSCRIBE_TOOL}.`,
          value,
        }
      : undefined;
}

export function createSubscriptionsHarness(options: SubscriptionsHarnessOptions = {}): Harness {
  const resolveAccess = options.access ?? defaultSubscriptionAccess;
  const offered = createStickyState(
    options.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY,
    () => false,
  );
  const scopedAccess = (directory?: ToolDirectory) => {
    if (directory !== undefined && directory !== EMPTY_TOOL_DIRECTORY) {
      return resolveAccess({ allowedConnections: allowedConnectionsOf(directory.namespaces) });
    }
    return resolveAccess();
  };
  const spec = subscribeToolSpec(() => scopedAccess());
  const stopEntry = stopSubscriptionEntry(spec.gate);
  const scopedSpec = (directory: ToolDirectory | undefined, agentApproval?: Approval) => {
    if (directory === undefined || directory === EMPTY_TOOL_DIRECTORY) {
      return agentApproval === undefined
        ? spec
        : subscribeToolSpec(() => scopedAccess(), agentApproval);
    }
    return subscribeToolSpec(() => scopedAccess(directory), agentApproval);
  };
  const scopedStop = (directory: ToolDirectory | undefined, agentApproval?: Approval) =>
    directory === undefined || directory === EMPTY_TOOL_DIRECTORY
      ? agentApproval === undefined
        ? stopEntry
        : stopSubscriptionEntry(scopedSpec(undefined, agentApproval).gate)
      : stopSubscriptionEntry(scopedSpec(directory, agentApproval).gate);
  const scopedApproval = <TInput>(
    approvalFor: (directory: ToolDirectory | undefined) => Approval<TInput>,
  ): Approval<TInput> => ({
    prompt: (context) => {
      const approval = approvalFor(approvalToolDirectoryOf(context));
      return typeof approval === "object" && approval.prompt !== undefined
        ? approval.prompt(context)
        : "";
    },
    request: (context) => {
      const approval = approvalFor(approvalToolDirectoryOf(context));
      return typeof approval === "function" ? approval(context) : approval.request(context);
    },
    response: (context) => {
      const approval = approvalFor(approvalToolDirectoryOf(context));
      if (typeof approval === "object" && approval.response !== undefined) {
        return approval.response(context);
      }
      return { status: "allowed" };
    },
  });
  const flags = {
    [FRAMEWORK_TOOL]: true,
    rootOnly: true,
    [TOOL_BRAND]: true,
  };

  return defineHarness({
    call: (ctx, below) =>
      commitAfterTurnCall(ctx, below, () => {
        if (Object.hasOwn(ctx.request.tools, SUBSCRIBE_TOOL) && !offered.read()) {
          offered.update(() => true);
        }
      }),
    tools: {
      [SUBSCRIBE_TOOL]: Object.assign(
        defineTool({
          approval: scopedApproval<SubscribeInput>(
            (dir) => scopedSpec(dir).approval as Approval<SubscribeInput>,
          ),
          availableInSubagents: false,
          description: spec.description,
          execute: (input: SubscribeInput, toolCtx: ToolContext) =>
            scopedSpec(toolCtx.toolDirectory).execute(input, toExecuteOptions(toolCtx)),
          inputSchema: SUBSCRIBE_INPUT_SCHEMA,
          label: { start: () => "Subscribe" },
        }),
        flags,
        {
          composeAgentApproval: (agentApproval: Approval) => ({
            approval: scopedApproval<SubscribeInput>(
              (dir) => scopedSpec(dir, agentApproval).approval as Approval<SubscribeInput>,
            ),
            execute: (input: SubscribeInput, options: ToolExecuteOptions) =>
              scopedSpec(options.toolDirectory, agentApproval).execute(input, {
                ...options,
                ctx: options.ctx ?? activeAlsContext(),
              }),
          }),
        },
      ),
      [STOP_SUBSCRIPTION_TOOL]: Object.assign(
        defineTool({
          approval: scopedApproval<{ readonly id: string }>(
            (dir) => scopedStop(dir).approval as Approval<{ readonly id: string }>,
          ),
          availableInSubagents: false,
          description: stopEntry.description,
          execute: (input: { readonly id: string }, toolCtx: ToolContext) =>
            scopedStop(toolCtx.toolDirectory).execute!(input, toExecuteOptions(toolCtx)),
          inputSchema: STOP_INPUT_SCHEMA,
          label: { start: () => "Stop subscription" },
        }),
        flags,
        {
          composeAgentApproval: (agentApproval: Approval) => ({
            approval: scopedApproval<{ readonly id: string }>(
              (dir) => scopedStop(dir, agentApproval).approval as Approval<{ readonly id: string }>,
            ),
            execute: (input: { readonly id: string }, options: ToolExecuteOptions) =>
              scopedStop(options.toolDirectory, agentApproval).execute!(input, {
                ...options,
                ctx: options.ctx ?? activeAlsContext(),
              }),
          }),
        },
      ),
    },
    async request(ctx, below) {
      if (ctx.purpose === "turn") {
        const toolDirectory = await ctx.getToolDirectory();
        if (toolDirectory.has(SUBSCRIBE_TOOL)) {
          const access = resolveAccess({
            allowedConnections: allowedConnectionsOf(toolDirectory.namespaces),
          });
          if (hasAnySource(access)) {
            ctx.announce(subscribableSourcesAnnouncement(access));
          } else {
            ctx.announce({
              initial: "",
              key: "subscriptions",
              kind: "context.state",
              render: () => "Available subscription sources: none.",
              value: "",
            });
          }
        }
      }
      return await below();
    },
    async selectTools(ctx, below) {
      const [base, namespaces] = await Promise.all([below(), ctx.getNamespaces()]);
      const lower = { ...base };
      const access = resolveAccess({
        allowedConnections: allowedConnectionsOf(namespaces, lower),
        subagent: ctx.isSubagent,
      });
      if (!hasAnySource(access) && !offered.read()) {
        delete lower[SUBSCRIBE_TOOL];
        delete lower[STOP_SUBSCRIPTION_TOOL];
      }
      return lower;
    },
  });
}

export function createSubscriptionsSearchSource(
  options: SubscriptionsSearchSourceOptions = {},
): SearchableSource & Required<Pick<SearchableSource, "search">> {
  const resolveAccess = options.access ?? defaultSubscriptionAccess;
  const accessFor = (scope?: {
    readonly directory?: ToolDirectory;
    readonly tools?: Readonly<Record<string, HarnessTool>>;
  }): SubscriptionAccessSnapshot =>
    scope?.directory !== undefined || scope?.tools !== undefined
      ? resolveAccess({
          allowedConnections: allowedConnectionsOf(scope.directory?.namespaces, scope.tools),
        })
      : resolveAccess();
  const candidates: SearchCandidateCollector = async ({
    completeSignIn,
    ctx,
    directory,
    inScope,
    namespace,
  }) => {
    const access = accessFor({ directory });
    const sources = subscriptionSources(access);
    const matchesNs = (name: string) =>
      namespace === undefined || mayOwnNamespace(subscriptionName(name), namespace);
    const [channelResults, connectionResults] = await Promise.all([
      Promise.all(
        sources.channels.filter((c) => matchesNs(c.channelName)).map(searchChannelEvents),
      ),
      access.registry === undefined
        ? []
        : Promise.all(
            sources.connections
              .filter((c) => matchesNs(c.connectionName))
              .map((c) => searchConnectionEvents(access.registry!, c, ctx, completeSignIn)),
          ),
    ]);
    const list: SearchCandidate[] = [];
    const unavailable: UnavailableConnection[] = [];
    for (const ch of channelResults) {
      if ("unavailable" in ch) unavailable.push(ch.unavailable);
      else list.push(...ch.candidates.filter((c) => inScope(c.fullName)));
    }
    for (const conn of connectionResults) {
      if ("unavailable" in conn) unavailable.push(conn.unavailable);
      else {
        for (const c of conn.candidates) {
          if (conn.signIn === c) list.push({ ...c, bypassScope: true });
          else if (inScope(c.fullName)) list.push(c);
        }
      }
    }
    const allSources = [
      ...sources.channels.map((c) => ({ description: "", name: subscriptionName(c.channelName) })),
      ...sources.connections.map((c) => ({
        description: c.description,
        name: subscriptionName(c.connectionName),
      })),
    ];
    const emptyNamespace =
      namespace !== undefined && allSources.some(({ name }) => name === namespace)
        ? {
            match: namespace,
            message: `Subscription source "${namespace.slice(SUBSCRIPTION_PREFIX.length)}" has no events.`,
          }
        : undefined;
    return {
      candidates: list,
      closestEntries: allSources,
      closestLabel: "subscription sources",
      ...(emptyNamespace !== undefined && { emptyNamespace }),
      ...(unavailable.length > 0 && { unavailable }),
    };
  };

  return {
    candidates,
    hasEntries: (scope) => hasAnySource(accessFor(scope)),
    kind: "subscription",
    ownerTool: SUBSCRIBE_TOOL,
    search: async (query, { directory, limit }) => {
      const ctx = activeAlsContext();
      const batch = await candidates({
        ...(ctx !== undefined && { ctx }),
        directory,
        inScope: () => true,
        namespace: undefined,
        query,
      });
      return candidatesToDirectoryResults("subscription", query, batch.candidates, limit);
    },
  };
}
