import {
  legacyHandoverPayloads,
  parseLegacyV30Handoff,
  type LegacyV30HandoffInput,
} from "#backcompat/v30-handoff/index.js";
import type { DeliverHookPayload, DeliverPayload, SessionCommand } from "#channel/types.js";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_STREAM_VERSION_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { readBundledCompiledArtifacts } from "#execution/session/runtime-artifacts-source.js";
import type { SessionInboxPayload } from "#execution/session-inbox/inbox.js";
import { isUserModelMessage, type HarnessModelMessage } from "#harness/messages.js";
import type { HarnessStepInput, SubmittedAnswer } from "#harness/types.js";
import {
  createInitialSessionRecord,
  splitSessionContext,
  toPendingDelivery,
} from "#hosts/fenced/session-record.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import { userPartsOf } from "#hosts/runtime/delivery.js";
import { workflowCallbacks } from "#hosts/runtime/workflow-host.js";
import { deriveEveWorldActorQueueNamespace } from "#hosts/world/queue-namespace.js";
import {
  ContinuationAliasConflictError,
  createRunIo,
  mintWorldRunId,
  requireFencedWorld,
  type MailboxEntry,
  type WorldSessionRecord,
} from "#hosts/world/world-actor-io.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { resolveInstalledOrDefaultWorld } from "#hosts/world/world-resolve.js";
import { recordCodeUpgradeCompleted, writeCodeUpgradeState } from "#kernel/upgrade.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { normalizeEveAttributes } from "#shared/normalize-attributes.js";

export const LEGACY_SESSION_ALIAS_PREFIX = "legacy-session:";

export function legacySessionAliasToken(oldSessionId: string): string {
  return `${LEGACY_SESSION_ALIAS_PREFIX}${oldSessionId}`;
}

export interface AdoptLegacyV30Options {
  readonly agentKey?: string;
  readonly queueNamespace?: string;
  readonly resumeHook?: (token: string, payload: unknown) => Promise<unknown>;
  readonly world?: WorldPort;
}

export type AdoptLegacyV30Result =
  | { readonly adopted: true; readonly runId: string; readonly sessionId: string }
  | { readonly adopted: false; readonly reason: "unsupported-checkpoint" };

function isHookNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.name === "HookNotFoundError";
}

function resolveInstalledEveVersion(): string | undefined {
  const ua = createEveCoreHost().telemetry?.packageUserAgent?.();
  if (ua === undefined) return undefined;
  const slash = ua.lastIndexOf("/");
  return slash >= 0 && slash + 1 < ua.length ? ua.slice(slash + 1) : undefined;
}

async function resolveBundledAgentName(): Promise<string | undefined> {
  const bundled = readBundledCompiledArtifacts();
  if (bundled === null) return undefined;
  if (bundled.agentEntry?.agentName !== undefined) return bundled.agentEntry.agentName;
  if (bundled.agentConfig?.name !== undefined) return bundled.agentConfig.name;
  const loaded = await bundled.loadAgentEntry?.().catch(() => undefined);
  return loaded?.agentName;
}

function collectBufferedPayloads(
  rawBuffered: unknown,
  delivery: DeliverHookPayload | undefined,
): SessionInboxPayload[] {
  const collected: SessionInboxPayload[] = [];
  if (delivery !== undefined) collected.push(delivery);
  const directHandover = legacyHandoverPayloads(rawBuffered);
  if (directHandover !== undefined) {
    collected.push(...directHandover);
    return collected;
  }
  if (Array.isArray(rawBuffered)) {
    for (const item of rawBuffered) {
      const unwrapped = legacyHandoverPayloads(item);
      if (unwrapped !== undefined) collected.push(...unwrapped);
      else if (isObject(item) && typeof item.kind === "string") {
        collected.push(item as SessionInboxPayload);
      }
    }
  }
  return collected;
}

function normalizeAdoptedHistory(
  history: readonly HarnessModelMessage[],
): readonly HarnessModelMessage[] {
  return history.map((message) => {
    const raw: unknown = message;
    if (isObject(raw) && raw.role === "user" && !isUserModelMessage(message)) {
      return { ...raw, kind: "user" } as HarnessModelMessage;
    }
    return message;
  });
}

function buildInputEntry(
  body: DeliverPayload,
  envelope: Pick<
    DeliverHookPayload | Extract<SessionCommand, { readonly kind: "send" }>,
    | "auth"
    | "idempotencyKey"
    | "preserveAuthAttributes"
    | "principalPolicy"
    | "reply"
    | "steeredBy"
    | "turnPolicy"
  >,
  fallbackDeliveryId: string | undefined,
): MailboxEntry {
  const deliveryId = envelope.idempotencyKey ?? fallbackDeliveryId ?? `d_${crypto.randomUUID()}`;
  const answers: SubmittedAnswer[] | undefined =
    body.answers !== undefined && body.answers.length > 0
      ? body.answers.map((answer) => ({
          deliveryId,
          interactionId: answer.interactionId,
          ...(answer.optionId !== undefined && { optionId: answer.optionId }),
          responder: envelope.auth ?? body.auth ?? null,
          responseId: `r_${crypto.randomUUID()}`,
          ...(answer.text !== undefined && { text: answer.text }),
        }))
      : undefined;
  const effectiveAuth = envelope.auth !== undefined ? envelope.auth : body.auth;
  const parts = body.message !== undefined ? userPartsOf(body.message) : [];
  const stepInput: HarnessStepInput = {
    ...(answers !== undefined && { answers }),
    ...(effectiveAuth !== undefined && { auth: effectiveAuth }),
    ...(body.context !== undefined && body.context.length > 0 && { context: body.context }),
    deliveries: [{ deliveryId, parts, ...(envelope.reply === true && { reply: true }) }],
    ...(body.history !== undefined && body.history.length > 0 && { history: body.history }),
    ...(body.message !== undefined && { message: body.message }),
    ...(isObject(body.metadata) && { metadata: body.metadata as JsonObject }),
    ...(body.outputSchema !== undefined && { outputSchema: body.outputSchema }),
    ...(envelope.preserveAuthAttributes !== undefined && {
      preserveAuthAttributes: envelope.preserveAuthAttributes,
    }),
    ...(envelope.principalPolicy !== undefined && { principalPolicy: envelope.principalPolicy }),
    ...(envelope.steeredBy !== undefined &&
      envelope.steeredBy.length > 0 && { steeredBy: envelope.steeredBy }),
    ...(envelope.turnPolicy !== undefined && { turnPolicy: envelope.turnPolicy }),
  };
  return { input: toPendingDelivery(stepInput), kind: "input" };
}

function toMailboxEntries(payload: SessionInboxPayload): readonly MailboxEntry[] {
  if (payload.kind === "cancel") {
    return [
      {
        kind: "cancel",
        ...(typeof payload.turnId === "string" && { turnId: payload.turnId }),
      },
    ];
  }
  if (payload.kind === "clear") {
    return [{ control: "clear", kind: "control" }];
  }
  if (payload.kind === "compact") {
    return [{ control: "compact", kind: "control" }];
  }
  if (payload.kind === "reset") {
    return [
      {
        control: {
          kind: "end",
          ...(payload.reason !== undefined && { reason: payload.reason }),
        },
        kind: "control",
      },
    ];
  }
  if (payload.kind === "send") {
    return [buildInputEntry(payload.payload, payload, payload.delivery?.deliveryId)];
  }
  if (payload.kind === "deliver") {
    return payload.payloads.map((body) => buildInputEntry(body, payload, undefined));
  }
  return [];
}

async function resumeConfirmHook(
  token: string,
  payload: unknown,
  customResume?: (token: string, payload: unknown) => Promise<unknown>,
): Promise<void> {
  try {
    if (customResume !== undefined) {
      await customResume(token, payload);
      return;
    }
    await workflowCallbacks.resumeRunnableHook(token, payload);
  } catch (error) {
    if (isHookNotFoundError(error)) return;
    throw error;
  }
}

export async function adoptLegacyV30SessionIntoWorldActorStep(
  input: LegacyV30HandoffInput,
  options: AdoptLegacyV30Options = {},
): Promise<AdoptLegacyV30Result> {
  const confirmToken = input.confirmToken ?? input.activationToken;
  const parsed = parseLegacyV30Handoff(input);
  if (parsed === undefined) {
    await resumeConfirmHook(
      confirmToken,
      {
        kind: "incompatible",
        ok: false,
        payloads: [],
        reason: "unsupported-checkpoint",
      },
      options.resumeHook,
    );
    return { adopted: false, reason: "unsupported-checkpoint" };
  }

  const resolvedWorld = await resolveInstalledOrDefaultWorld(options.world);
  try {
    const { world } = resolvedWorld;
    const specVersion = requireFencedWorld(world);
    const agentKey = options.agentKey ?? (await resolveBundledAgentName());
    const queueNamespace =
      options.queueNamespace ??
      (agentKey !== undefined ? deriveEveWorldActorQueueNamespace(agentKey) : undefined);
    const io = createRunIo(
      {
        ...(queueNamespace !== undefined && { queueNamespace }),
        world,
      },
      specVersion,
    );

    const legacyAlias = legacySessionAliasToken(parsed.sessionId);
    const existingAdopted = await io.resolveContinuationAlias(legacyAlias);
    if (existingAdopted !== undefined) {
      await resumeConfirmHook(
        parsed.confirmToken,
        { kind: "activated", ok: true, successorRunId: existingAdopted },
        options.resumeHook,
      );
      return { adopted: true, runId: existingAdopted, sessionId: existingAdopted };
    }

    const oldRun = await world.runs
      .get(parsed.sessionId, { resolveData: "none" })
      .catch(() => undefined);
    const eveVersion = resolveInstalledEveVersion();
    const attributes = normalizeEveAttributes({
      ...oldRun?.attributes,
      [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
      [EVE_STREAM_VERSION_ATTRIBUTE]: EVE_MESSAGE_STREAM_VERSION,
      [EVE_TYPE_ATTRIBUTE]: "session",
      ...(eveVersion !== undefined && { [EVE_VERSION_ATTRIBUTE]: eveVersion }),
    });

    const newRunId = mintWorldRunId(world);
    const ts = Date.now();
    const durableSession = parsed.sessionState.snapshot.session;
    const mergedContext: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed.serializedContext)) {
      if (key === "eve.agent" || key === "eve.channel" || key === "eve.compiledArtifacts") continue;
      mergedContext[key] = value;
    }
    if (parsed.capabilities !== undefined) {
      mergedContext["eve.capabilities"] = parsed.capabilities;
    }
    const contextSlice = splitSessionContext(mergedContext);
    const upgradedState = writeCodeUpgradeState(
      durableSession.state,
      recordCodeUpgradeCompleted(ts),
    );
    const idleTimeoutAt =
      parsed.timeoutDeadline !== undefined
        ? parsed.timeoutDeadline.getTime()
        : typeof parsed.timeoutMs === "number"
          ? ts + parsed.timeoutMs
          : undefined;
    const record: WorldSessionRecord = {
      ...createInitialSessionRecord(newRunId, ts, {
        ...(durableSession.rootSessionId !== undefined && {
          rootSessionId: durableSession.rootSessionId,
        }),
      }),
      ...contextSlice,
      ...(agentKey !== undefined && { agentKey }),
      compaction: durableSession.compaction ?? {},
      continuationToken:
        parsed.continuationTokens[0] ??
        (durableSession.continuationToken.length > 0
          ? durableSession.continuationToken
          : `actor:${newRunId}`),
      ...(parsed.admittedDeliveryKeys.length > 0 && {
        deliveredIds: [...parsed.admittedDeliveryKeys],
      }),
      ...(idleTimeoutAt !== undefined && { idleTimeoutAt }),
      ...(durableSession.outputSchema !== undefined && {
        outputSchema: durableSession.outputSchema,
      }),
      state: upgradedState,
    };

    const handle = await io.seedSession(newRunId, record, {
      createOptions: {
        attributes,
        fresh: true,
        runId: newRunId,
      },
      history: normalizeAdoptedHistory(parsed.history),
    });

    try {
      await io.bindContinuationAlias(newRunId, legacyAlias);
    } catch (error) {
      if (error instanceof ContinuationAliasConflictError) {
        const winner = await io.resolveContinuationAlias(legacyAlias);
        if (winner !== undefined) {
          await resumeConfirmHook(
            parsed.confirmToken,
            { kind: "activated", ok: true, successorRunId: winner },
            options.resumeHook,
          );
          return { adopted: true, runId: winner, sessionId: winner };
        }
      }
      throw error;
    }

    for (const token of parsed.continuationTokens) {
      await io.bindContinuationAlias(newRunId, token);
    }

    await resumeConfirmHook(
      parsed.confirmToken,
      { kind: "activated", ok: true, successorRunId: newRunId },
      options.resumeHook,
    );

    const buffered = collectBufferedPayloads(parsed.bufferedPayloads, parsed.delivery);
    let posted = 0;
    for (const payload of buffered) {
      for (const entry of toMailboxEntries(payload)) {
        await io.post(handle, entry);
        posted += 1;
      }
    }
    if (posted > 0) {
      await io.enqueue(handle, {
        ...(agentKey !== undefined && { agentKey }),
        eve: 1,
        reason: "handover",
        sessionId: newRunId,
      });
    }

    return { adopted: true, runId: newRunId, sessionId: newRunId };
  } finally {
    await resolvedWorld.release?.();
  }
}
