import { readRemoteReplySecret } from "#hosts/workflow/runtime/child-binding.js";
import {
  isRemoteReplyHookToken,
  parseDirectSessionReplyHookToken,
} from "#execution/callback-hook-tokens.js";
import { deliverToHostedHook } from "#execution/hosts.js";
import { resumeRunnableHook } from "#hosts/workflow/session-inbox/owner.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { z } from "zod";
import type { RouteContext } from "#definitions/authoring/channel.js";
import type { RuntimeSubagentChildResult } from "#shared/action-types.js";
import { known } from "#protocol/session-events/common.js";
import type { ResponseOutcome } from "#protocol/session-events/families/response.js";
import { interactionSchemas } from "#protocol/session-events/families/interaction-schemas.js";
import type { AgentTurnOutcome, AgentTurnResult } from "#shared/agent-turn-outcome.js";
import { jsonValueSchema } from "#shared/json-schemas.js";
import type { AttributedUsage, TokenUsage } from "#shared/token-usage.js";
import { isSafeModelId, validateUsageByModel, withUsageByModel } from "#shared/token-usage-math.js";
import {
  parseProtocolTwoInputCallback,
  PROTOCOL_TWO_INPUT_CALLBACK_KINDS,
  readProtocolTwoInputCallback,
} from "#backcompat/v26/protocol-two-callback.js";
import type { SubagentInteractionHookPayload } from "#channel/types.js";
import {
  readCallbackProtocol,
  REMOTE_CALLBACK_NOT_PENDING,
  REMOTE_CALLBACK_NOT_PENDING_MESSAGE,
  V26_INPUT_REMOTE_AGENT_PROTOCOL,
} from "#protocol/remote-agent-protocol.js";

const sessionInteractionCallbackSchema = z.object({
  callId: z.string().min(1),
  childSessionId: z.string().min(1),
  kind: z.literal("subagent-interaction"),
  subagentName: z.string().min(1),
  route: z
    .object({
      childContinuationToken: z.string().min(1),
      childSessionInbox: z
        .object({ sessionId: z.string().min(1) })
        .strict()
        .optional(),
      inputSource: z.string().min(1).optional(),
      remote: z
        .object({
          name: z.string().min(1),
          url: z.string().url(),
          forwardPrincipal: z.boolean().optional(),
          sessionId: z.string().min(1),
          resolverId: z.string().min(1).optional(),
        })
        .strict()
        .optional(),
    })
    .optional(),
  events: z.array(
    z.discriminatedUnion("type", [
      interactionSchemas["interaction.opened"],
      interactionSchemas["interaction.settled"],
      z.object({
        type: z.literal("response.admitted"),
        data: z.object({ deliveryId: z.string().optional(), interactionId: z.string() }),
      }),
      z.object({
        type: z.literal("response.settled"),
        data: z.object({
          deliveryId: z.string().optional(),
          interactionId: z.string(),
          outcome: known<ResponseOutcome>(),
          reason: z.string().optional(),
        }),
      }),
    ]),
  ),
});

const tokenUsageWithCostSchema: z.ZodType<TokenUsage> = z.object({
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative(),
  marketCostUsd: z.number().finite().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative(),
});

const agentTurnResultSchema: z.ZodType<AgentTurnResult> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("succeeded"), output: jsonValueSchema }),
  z.strictObject({ error: jsonValueSchema, kind: z.literal("failed") }),
  z.strictObject({ kind: z.literal("cancelled") }),
]);

const usageByModelWithCostSchema = z.record(
  z.string().refine(isSafeModelId),
  tokenUsageWithCostSchema,
);

const attributedUsageWithCostSchema: z.ZodType<AttributedUsage> = z.object({
  byModel: usageByModelWithCostSchema.optional(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative(),
  marketCostUsd: z.number().finite().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative(),
});

const agentTurnOutcomeWithCostSchema: z.ZodType<AgentTurnOutcome> = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("parked"),
    result: agentTurnResultSchema,
    usageDelta: attributedUsageWithCostSchema,
  }),
  z.strictObject({
    kind: z.literal("terminal"),
    result: agentTurnResultSchema,
    usageDelta: attributedUsageWithCostSchema,
  }),
]);

const sessionResultCallbackSchema = z.discriminatedUnion("kind", [
  z.object({
    callId: z.string().min(1),
    kind: z.literal("turn.completed"),
    outcome: agentTurnOutcomeWithCostSchema,
    output: jsonValueSchema.optional(),
    subagentName: z.string().min(1),
  }),
  z.object({
    callId: z.string().min(1),
    error: jsonValueSchema,
    kind: z.literal("turn.failed"),
    outcome: agentTurnOutcomeWithCostSchema,
    subagentName: z.string().min(1),
  }),
]);

export async function handleSessionCallbackRequest(
  request: Request,
  ctx: RouteContext,
): Promise<Response> {
  const token = ctx.params.token;
  if (typeof token !== "string" || token.length === 0) {
    return Response.json({ error: "Missing callback token.", ok: false }, { status: 400 });
  }
  if (!isRemoteReplyHookToken(token)) return callbackNotPending();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body.", ok: false }, { status: 400 });
  }

  const forwarded = readInteractionCallback(body, readCallbackProtocol(request.url));
  if (forwarded === null) {
    return Response.json({ error: "Invalid session input callback.", ok: false }, { status: 400 });
  }
  if (isEmptyRelay(forwarded)) return Response.json({ ok: true }, { status: 202 });
  const result = forwarded === undefined ? projectSessionCallbackResult(body) : undefined;
  if (result instanceof Response) return result;

  try {
    const payload = forwarded ?? { kind: "runtime-action-result", results: [result] };
    let targetToken = token;
    const direct = parseDirectSessionReplyHookToken(token);
    if (direct !== undefined) {
      const { parentSessionId, secret } = direct;
      const binding = await readRemoteReplySecret(parentSessionId, secret);
      if (binding === undefined) return callbackNotPending();
      if (forwarded !== undefined) {
        const isInteraction =
          Reflect.get(forwarded, "kind") === "subagent-interaction" &&
          typeof Reflect.get(forwarded, "callId") === "string" &&
          typeof Reflect.get(forwarded, "childSessionId") === "string";
        if (!isInteraction) return callbackNotPending();
        const interaction = forwarded as SubagentInteractionHookPayload;
        if (interaction.callId !== binding.callId) return callbackNotPending();
        if (
          binding.childSessionId !== undefined &&
          interaction.childSessionId !== binding.childSessionId
        ) {
          return callbackNotPending();
        }
      } else if (result === undefined || result.callId !== binding.callId) {
        return callbackNotPending();
      }
      targetToken = sessionInboxHookToken(sessionCommandHookToken(parentSessionId));
    }
    if (!(await deliverToHostedHook(targetToken, payload))) {
      await resumeRunnableHook(targetToken, payload);
    }
  } catch {
    return callbackNotPending();
  }

  return Response.json({ ok: true }, { status: 202 });
}

function callbackNotPending(): Response {
  return Response.json(
    { code: REMOTE_CALLBACK_NOT_PENDING, error: REMOTE_CALLBACK_NOT_PENDING_MESSAGE, ok: false },
    { status: 404 },
  );
}

function readInteractionCallback(
  body: unknown,
  agreedProtocol: number | undefined,
): SubagentInteractionHookPayload | object | null | undefined {
  const kind = callbackKind(body);
  if (kind === "subagent-interaction") {
    const parsed = sessionInteractionCallbackSchema.safeParse(body);
    return parsed.success ? (parsed.data as SubagentInteractionHookPayload) : null;
  }
  if (!PROTOCOL_TWO_INPUT_CALLBACK_KINDS.has(kind)) return undefined;
  if (agreedProtocol === V26_INPUT_REMOTE_AGENT_PROTOCOL)
    return readProtocolTwoInputCallback(body) ?? null;
  if (agreedProtocol === undefined) return parseProtocolTwoInputCallback(body) ?? null;
  return undefined;
}

function isEmptyRelay(payload: object | null | undefined): boolean {
  if (payload === null || payload === undefined) return false;
  if (Reflect.get(payload, "kind") !== "subagent-interaction") return false;
  const events: unknown = Reflect.get(payload, "events");
  return Array.isArray(events) && events.length === 0;
}

function callbackKind(value: unknown): unknown {
  if (value === null || typeof value !== "object") return undefined;
  return Reflect.get(value, "kind");
}

function projectSessionCallbackResult(value: unknown): RuntimeSubagentChildResult | Response {
  if (value === null || typeof value !== "object") {
    return Response.json({ error: "Expected a JSON object.", ok: false }, { status: 400 });
  }

  const kind = callbackKind(value);
  if (kind !== "turn.completed" && kind !== "turn.failed") {
    return Response.json({ error: "Unsupported callback kind.", ok: false }, { status: 400 });
  }

  const rawOutcome = Reflect.get(value, "outcome");
  const rawUsageDelta =
    rawOutcome !== null && typeof rawOutcome === "object"
      ? Reflect.get(rawOutcome, "usageDelta")
      : undefined;
  const rawByModel =
    rawUsageDelta !== null && typeof rawUsageDelta === "object"
      ? Reflect.get(rawUsageDelta, "byModel")
      : undefined;
  if (
    rawByModel !== undefined &&
    (rawByModel === null ||
      typeof rawByModel !== "object" ||
      Array.isArray(rawByModel) ||
      Object.keys(rawByModel).some((key) => !isSafeModelId(key)))
  ) {
    return Response.json({ error: "Invalid session result callback.", ok: false }, { status: 400 });
  }

  const parsed = sessionResultCallbackSchema.safeParse(value);
  if (!parsed.success) {
    return Response.json({ error: "Invalid session result callback.", ok: false }, { status: 400 });
  }
  const payload = parsed.data;
  const rawDelta: AttributedUsage = payload.outcome.usageDelta;
  const validatedByModel = validateUsageByModel(rawDelta, rawDelta.byModel);
  if (!validatedByModel.ok) {
    return Response.json({ error: "Invalid session result callback.", ok: false }, { status: 400 });
  }
  const usageDelta = withUsageByModel(rawDelta, validatedByModel.byModel);
  const outcome: AgentTurnOutcome = { ...payload.outcome, usageDelta };

  if (payload.kind === "turn.completed") {
    return {
      callId: payload.callId,
      kind: "subagent-result",
      origin: "child",
      outcome,
      output: payload.output ?? "",
      subagentName: payload.subagentName,
      usage: usageDelta,
    };
  }

  return {
    callId: payload.callId,
    isError: true,
    kind: "subagent-result",
    origin: "child",
    outcome,
    output: payload.error,
    subagentName: payload.subagentName,
  };
}
