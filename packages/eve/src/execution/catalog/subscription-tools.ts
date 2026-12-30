import { scopeApprovalEvaluation } from "#approval/evaluation.js";
import { resolveApprovalPolicy, type Approval, type ApprovalPrompt } from "#approval/definition.js";
import { requesterOnlyResponse } from "#approval/requester-only.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import {
  EVENT_SUBSCRIBE_ACTION,
  toolFilterMayOfferEvents,
} from "#execution/subscriptions/actions.js";
import {
  subscribeToChannel,
  offeredSubscriptions,
  ttlSchema,
  type ConnectionSubscriptionGate,
  type OfferedSubscription,
  type SubscribeInput,
} from "#execution/subscriptions/tools.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import { formatDuration } from "#shared/format-duration.js";
import { isObject } from "#shared/guards.js";
import type { ToolExecuteOptions } from "#tools/definition.js";
import { defineJsonSchema } from "#tools/schema.js";

import { connectionEventActionApproval, runConnectionEventAction } from "./connection-entry.js";
import type { Callable } from "./step-catalog.js";

export type SubscriptionCallable = {
  readonly agentApproval?: Approval;
  readonly channels: Callable["channels"];
  readonly connections: Callable["connections"];
  readonly registry?: Callable["registry"];
  readonly subagent: boolean;
};

export interface SubscriptionSources {
  readonly channels: readonly OfferedSubscription[];
  readonly connections: readonly ResolvedConnectionDefinition[];
}

export function subscriptionSources(
  callable: Pick<Callable, "channels" | "connections" | "subagent">,
): SubscriptionSources {
  if (callable.subagent) return { channels: [], connections: [] };
  return {
    channels: offeredSubscriptions(callable.channels),
    connections: callable.connections.filter(
      (connection) =>
        connection.experimental_events !== undefined && toolFilterMayOfferEvents(connection.tools),
    ),
  };
}

export const SUBSCRIBE_INPUT_SCHEMA = defineJsonSchema<SubscribeInput>({
  type: "object",
  additionalProperties: false,
  required: ["source", "event", "input", "ttlMs"],
  properties: {
    source: {
      type: "string",
      description: `The channel or connection that emits the event, as ${SEARCH_TOOL_NAME} returns it.`,
    },
    event: {
      type: "string",
      description: `The event's exact name, as ${SEARCH_TOOL_NAME} returns it.`,
    },
    input: {
      type: "object",
      description: `The event's input, matching the signature ${SEARCH_TOOL_NAME} returns.`,
    },
    ttlMs: ttlSchema(),
  },
});

export function subscribeToolSpec(resolveCallable: () => SubscriptionCallable) {
  const gate = connectionGate(resolveCallable);
  const connectionNamed = (source: unknown): string | undefined =>
    typeof source === "string" &&
    subscriptionSources(resolveCallable()).connections.some((c) => c.connectionName === source)
      ? source
      : undefined;
  const subscribePrompt: ApprovalPrompt = (context) => {
    const conn = connectionNamed(context.input.source);
    return (conn && gate.authoredPrompt(conn)?.(context)) ?? defaultSubscribePrompt(context.input);
  };
  return {
    approval: gate.approval(
      (toolInput) => (isObject(toolInput) ? connectionNamed(toolInput.source) : undefined),
      subscribePrompt,
      (toolInput) => String(isObject(toolInput) ? toolInput.event : ""),
    ),
    description: subscribeDescription(),
    execute: (input: SubscribeInput, options: ToolExecuteOptions) => {
      const { channels, connections } = subscriptionSources(resolveCallable());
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
    gate,
  };
}

export function defaultSubscribePrompt(input: Record<string, unknown>): string {
  const ttl =
    typeof input.ttlMs === "number" ? `for ${formatDuration(input.ttlMs)}` : "until stopped";
  return `Subscribe to ${JSON.stringify(input.event)} events from ${JSON.stringify(input.source)} ${ttl}, with input ${JSON.stringify(input.input)}?`;
}

export function connectionGate(
  source:
    | Pick<SubscriptionCallable, "agentApproval" | "connections" | "registry">
    | (() => Pick<SubscriptionCallable, "agentApproval" | "connections" | "registry">),
): ConnectionSubscriptionGate {
  const read = typeof source === "function" ? source : () => source;
  const approvalOf = (name: string | undefined) => {
    const { agentApproval, connections, registry } = read();
    const connection = connections.find(({ connectionName }) => connectionName === name);
    return connection === undefined || registry === undefined
      ? undefined
      : connectionEventActionApproval(connection, agentApproval);
  };
  return {
    authoredPrompt: (name) => {
      const approval = approvalOf(name);
      return typeof approval === "object" ? approval.prompt : undefined;
    },
    approval: (connectionOf, prompt, consentKey) => ({
      prompt,
      request: async (context) => {
        const connection = await connectionOf(context.toolInput);
        const approval = approvalOf(connection);
        const { agentApproval } = read();
        if (approval === undefined) {
          return agentApproval === undefined
            ? undefined
            : resolveApprovalPolicy(agentApproval)(context);
        }
        return resolveApprovalPolicy(approval)(
          scopeApprovalEvaluation(
            context,
            JSON.stringify([connection, consentKey(context.toolInput)]),
          ),
        );
      },
      response: async (context) => {
        const approval: Approval | undefined = approvalOf(
          await connectionOf(context.request.toolInput),
        );
        const ownResponse =
          typeof approval === "object" && approval.response !== undefined
            ? approval.response
            : undefined;
        const { agentApproval } = read();
        const agentResponse =
          typeof agentApproval === "object" && agentApproval.response !== undefined
            ? agentApproval.response
            : undefined;
        if (agentResponse !== undefined) {
          const agentDecision = await agentResponse(context);
          if (agentDecision.status === "rejected") return agentDecision;
        }
        if (ownResponse !== undefined) return await ownResponse(context);
        if (agentResponse !== undefined) return { status: "allowed" };
        return requesterOnlyResponse(context);
      },
    }),
    run: (connectionName, action, input, options) => {
      const { agentApproval, connections, registry } = read();
      const connection = connections.find((entry) => entry.connectionName === connectionName);
      if (connection === undefined || registry === undefined) {
        throw new Error("Unknown subscription for this caller.");
      }
      return runConnectionEventAction(registry, connection, action, input, options, agentApproval);
    },
  };
}

export function subscribeDescription(): string {
  return [
    "Subscribe to future events from a channel or an MCP connection for `ttlMs` milliseconds, or pass `null` to keep the subscription until stopped.",
    `Find the source, the event name and the event's \`input\` with ${SEARCH_TOOL_NAME} first, for example { query: "subscriptions__<source>__" } or words such as "check suite"; an event the source does not emit is rejected with the closest names.`,
    "Channel events arrive in this conversation as queued messages after the current turn.",
    "Subscribing again from this session with the same source, event, and input returns the existing subscription.",
  ].join(" ");
}
