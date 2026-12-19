import { activeAlsContext } from "#context/container.js";
import { defineState, type StateHandle } from "#definitions/authoring/state.js";
import type {
  DirectorySearchResult,
  SearchableSource,
} from "#execution/catalog/directory-harness.js";
import { compareCodeUnits, rankCandidates } from "#execution/catalog/rank.js";
import {
  mayOwnNamespace,
  SEARCH_CANDIDATES,
  searchChannelEvents,
  searchConnectionEvents,
  SUBSCRIPTION_PREFIX,
  subscriptionName,
  type SearchCandidate,
  type SearchCandidateCollector,
  type UnavailableConnection,
} from "#execution/catalog/search.js";
import {
  connectionGate,
  defaultSubscribePrompt,
  SUBSCRIBE_INPUT_SCHEMA,
  subscribeDescription,
  subscriptionSources,
} from "#execution/catalog/subscription-tools.js";
import {
  readSubscriptionAccess,
  type SubscriptionAccessSnapshot,
} from "#execution/subscriptions/runtime-access.js";
import type { Approval, ApprovalPrompt } from "#approval/definition.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { EVENT_SUBSCRIBE_ACTION } from "#runtime/subscriptions/actions.js";
import {
  STOP_SUBSCRIPTION_TOOL,
  stopSubscriptionEntry,
  SUBSCRIBE_TOOL,
  subscribeToChannel,
  type ConnectionSubscriptionGate,
  type SubscribeInput,
} from "#runtime/subscriptions/tools.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import {
  defineHarness,
  type Harness,
  type HarnessAnnouncementInput,
} from "#shared/harness-definition.js";
import {
  defineTool,
  type DynamicToolEntry,
  type ToolContext,
  type ToolExecuteOptions,
} from "#tools/definition.js";
import { defineJsonSchema } from "#tools/schema.js";

const FRAMEWORK_TOOL = /*#__PURE__*/ Symbol.for("eve.framework-tool");
const DEFAULT_STICKY_STATE_KEY = "eve/subscriptions-offered";
const MAX_LISTED_SUBSCRIPTIONS = 20;

export interface SubscriptionsHarnessOptions {
  readonly access?: () => SubscriptionAccessSnapshot;
  readonly stickyStateKey?: string;
}

export interface SubscriptionsSearchSourceOptions {
  readonly access?: () => SubscriptionAccessSnapshot;
}

const offeredStates = new Map<string, StateHandle<boolean>>();

function offeredStateFor(key: string): StateHandle<boolean> {
  let handle = offeredStates.get(key);
  if (handle === undefined) {
    handle = defineState<boolean>(key, () => false);
    offeredStates.set(key, handle);
  }
  return handle;
}

function readOfferedState(handle: StateHandle<boolean>): boolean {
  try {
    return handle.get();
  } catch {
    return false;
  }
}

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

function createDynamicGate(
  resolveAccess: () => SubscriptionAccessSnapshot,
): ConnectionSubscriptionGate {
  const gate = () => {
    const access = resolveAccess();
    return connectionGate({
      agentApproval: access.agentApproval,
      connections: access.connections,
      registry: access.registry,
    });
  };
  return {
    approval: (connectionOf, prompt, consentKey) => ({
      prompt,
      request: async (context) => {
        const inner = gate().approval(connectionOf, prompt, consentKey);
        if (typeof inner === "object" && "request" in inner && inner.request !== undefined) {
          return await inner.request(context);
        }
        return undefined;
      },
      response: async (context) => {
        const inner = gate().approval(connectionOf, prompt, consentKey);
        if (typeof inner === "object" && "response" in inner && inner.response !== undefined) {
          return await inner.response(context);
        }
        return { status: "allowed" };
      },
    }),
    authoredPrompt: (connectionName) => gate().authoredPrompt(connectionName),
    run: (connectionName, action, input, options) =>
      gate().run(connectionName, action, input, options),
  };
}

function createSubscribeTool(
  resolveAccess: () => SubscriptionAccessSnapshot,
  includeAgentApproval: boolean,
): DynamicToolEntry {
  const gate = createDynamicGate(resolveAccess);
  const subscribePrompt: ApprovalPrompt = (context) => {
    const source = typeof context.input.source === "string" ? context.input.source : undefined;
    const { connections } = subscriptionSources(resolveAccess());
    const hasConnection = connections.some(({ connectionName }) => connectionName === source);
    const authored = hasConnection ? gate.authoredPrompt(source) : undefined;
    return authored?.(context) ?? defaultSubscribePrompt(context.input);
  };
  const approval = gate.approval(
    (toolInput) => {
      const source = isObject(toolInput) ? toolInput.source : undefined;
      const { connections } = subscriptionSources(resolveAccess());
      return typeof source === "string" &&
        connections.some(({ connectionName }) => connectionName === source)
        ? source
        : undefined;
    },
    subscribePrompt,
    (toolInput) => String(isObject(toolInput) ? toolInput.event : ""),
  ) as Approval<SubscribeInput>;
  const tool = defineTool({
    approval,
    availableInSubagents: false,
    description: subscribeDescription(),
    execute: (input: SubscribeInput, toolCtx: ToolContext) => {
      const access = resolveAccess();
      const { channels, connections } = subscriptionSources(access);
      const options = toExecuteOptions(toolCtx);
      if (channels.some(({ channelName }) => channelName === input.source)) {
        return subscribeToChannel(channels, input, options.abortSignal, options.ctx);
      }
      if (connections.some(({ connectionName }) => connectionName === input.source)) {
        return gate.run(
          input.source,
          EVENT_SUBSCRIBE_ACTION,
          { event: input.event, arguments: input.input, ttlMs: input.ttlMs },
          options,
        );
      }
      throw new Error(
        `Unknown subscription source "${input.source}". Find sources and their events with ${SEARCH_TOOL_NAME}.`,
      );
    },
    inputSchema: SUBSCRIBE_INPUT_SCHEMA,
    label: { start: () => "Subscribe" },
  });
  return Object.assign(tool, {
    ...(includeAgentApproval && { agentApprovalIncluded: true }),
    [FRAMEWORK_TOOL]: true,
    [TOOL_BRAND]: true,
  });
}

const STOP_SUBSCRIPTION_INPUT_SCHEMA = defineJsonSchema<{ readonly id: string }>({
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
  additionalProperties: false,
});

function createStopSubscriptionTool(
  resolveAccess: () => SubscriptionAccessSnapshot,
  includeAgentApproval: boolean,
): DynamicToolEntry {
  const gate = createDynamicGate(resolveAccess);
  const entry = stopSubscriptionEntry(gate);
  const approval = entry.approval as Approval<{ readonly id: string }>;
  const tool = defineTool({
    approval,
    availableInSubagents: false,
    description: entry.description,
    execute: (input: { readonly id: string }, toolCtx: ToolContext) =>
      entry.execute!(input, toExecuteOptions(toolCtx)),
    inputSchema: STOP_SUBSCRIPTION_INPUT_SCHEMA,
    label: { start: () => "Stop subscription" },
  });
  return Object.assign(tool, {
    ...(includeAgentApproval && { agentApprovalIncluded: true }),
    [FRAMEWORK_TOOL]: true,
    [TOOL_BRAND]: true,
  });
}

function subscribableSourcesAnnouncement(
  access: SubscriptionAccessSnapshot,
): HarnessAnnouncementInput {
  const { channels, connections } = subscriptionSources(access);
  const names = [
    ...channels.map(({ channelName }) => channelName),
    ...connections.map(({ connectionName }) => connectionName),
  ].sort(compareCodeUnits);
  const items = names.slice(0, MAX_LISTED_SUBSCRIPTIONS);
  const more = names.length > MAX_LISTED_SUBSCRIPTIONS;
  const value = JSON.stringify({ items, more });
  const empty = JSON.stringify({ items: [], more: false });
  return (req) =>
    Object.hasOwn(req.tools, SUBSCRIBE_TOOL)
      ? {
          initial: empty,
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
  const resolveAccess = options.access ?? (() => readSubscriptionAccess());
  const offeredState = offeredStateFor(options.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY);
  const includeAgentApproval = true;
  const subscribeTool = createSubscribeTool(resolveAccess, includeAgentApproval);
  const stopTool = createStopSubscriptionTool(resolveAccess, includeAgentApproval);

  return defineHarness({
    async call(ctx, below) {
      if (
        ctx.purpose !== "turn" ||
        !Object.hasOwn(ctx.request.tools, SUBSCRIBE_TOOL) ||
        readOfferedState(offeredState)
      ) {
        return await below();
      }
      let succeeded = false;
      try {
        const result = await below();
        succeeded = true;
        return result;
      } finally {
        if (succeeded || ctx.hasEmittedOutput) {
          try {
            offeredState.update(() => true);
          } catch {
            void 0;
          }
        }
      }
    },
    provideTools: {
      [SUBSCRIBE_TOOL]: subscribeTool,
      [STOP_SUBSCRIPTION_TOOL]: stopTool,
    },
    async request(ctx, below) {
      if (ctx.purpose === "turn" && ctx.toolDirectory.has(SUBSCRIBE_TOOL)) {
        const access = resolveAccess();
        const { channels, connections } = subscriptionSources(access);
        if (channels.length > 0 || connections.length > 0) {
          ctx.announce(subscribableSourcesAnnouncement(access));
        } else if (readOfferedState(offeredState)) {
          ctx.announce({
            initial: [],
            key: "subscriptions",
            kind: "context.state",
            render: () => "Available subscription sources: none.",
            value: [],
          });
        }
      }
      return await below();
    },
    async tools(_ctx, below) {
      const lower = { ...(await below()) };
      const { channels, connections } = subscriptionSources(resolveAccess());
      const hasSources = channels.length > 0 || connections.length > 0;
      if (!hasSources && !readOfferedState(offeredState)) {
        delete lower[SUBSCRIBE_TOOL];
        delete lower[STOP_SUBSCRIPTION_TOOL];
      }
      return lower;
    },
  });
}

export const subscriptionsHarness: Harness = /*#__PURE__*/ createSubscriptionsHarness();

export function createSubscriptionsSearchSource(
  options: SubscriptionsSearchSourceOptions = {},
): SearchableSource {
  const resolveAccess = options.access ?? (() => readSubscriptionAccess());
  const collectCandidates: SearchCandidateCollector = async ({ ctx, inScope, namespace }) => {
    const access = resolveAccess();
    const sources = subscriptionSources(access);
    const channelResults = await Promise.all(
      sources.channels
        .filter(
          ({ channelName }) =>
            namespace === undefined || mayOwnNamespace(subscriptionName(channelName), namespace),
        )
        .map(searchChannelEvents),
    );
    const candidates: SearchCandidate[] = [];
    const unavailable: UnavailableConnection[] = [];
    for (const channel of channelResults) {
      if ("unavailable" in channel) unavailable.push(channel.unavailable);
      else candidates.push(...channel.candidates.filter((c) => inScope(c.fullName)));
    }
    const { registry } = access;
    if (registry !== undefined) {
      const matchingConnections = sources.connections.filter(
        ({ connectionName }) =>
          namespace === undefined || mayOwnNamespace(subscriptionName(connectionName), namespace),
      );
      const connectionResults = await Promise.all(
        matchingConnections.map((connection) => searchConnectionEvents(registry, connection, ctx)),
      );
      for (const connection of connectionResults) {
        if ("unavailable" in connection) {
          unavailable.push(connection.unavailable);
        } else {
          for (const candidate of connection.candidates) {
            if (connection.signIn === candidate) {
              candidates.push({ ...candidate, bypassScope: true });
            } else if (inScope(candidate.fullName)) {
              candidates.push(candidate);
            }
          }
        }
      }
    }
    const allSources = [
      ...sources.channels.map(({ channelName }) => ({
        description: "",
        name: subscriptionName(channelName),
      })),
      ...sources.connections.map(({ connectionName, description }) => ({
        description,
        name: subscriptionName(connectionName),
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
      candidates,
      closestEntries: allSources,
      closestLabel: "subscription sources",
      ...(emptyNamespace !== undefined && { emptyNamespace }),
      ...(unavailable.length > 0 && { unavailable }),
    };
  };

  const source: SearchableSource = {
    hasEntries: () => {
      const { channels, connections } = subscriptionSources(resolveAccess());
      return channels.length > 0 || connections.length > 0;
    },
    kind: "subscription",
    ownerTool: SUBSCRIBE_TOOL,
    search: async (query, { directory, limit }) => {
      const ctx = activeAlsContext();
      const batch = await collectCandidates({
        ...(ctx !== undefined && { ctx }),
        directory,
        inScope: () => true,
        namespace: undefined,
        query,
      });
      const matches = rankCandidates(query, batch.candidates);
      const sliced = limit === undefined ? matches : matches.slice(0, limit);
      return sliced.map((candidate): DirectorySearchResult => {
        const result = candidate.result();
        const details: JsonValue | undefined =
          "event" in result
            ? { event: result.event, signature: result.signature, source: result.source }
            : "tool" in result
              ? { signature: result.signature, tool: result.tool }
              : undefined;
        return {
          description: candidate.description,
          ...(details !== undefined && { details }),
          kind: "subscription",
          name: candidate.fullName,
        };
      });
    },
  };
  Object.defineProperty(source, SEARCH_CANDIDATES, { value: collectCandidates });
  return source;
}

export const subscriptionsSearchSource: SearchableSource =
  /*#__PURE__*/ createSubscriptionsSearchSource();
