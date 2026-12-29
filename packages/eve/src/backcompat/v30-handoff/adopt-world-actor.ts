import {
  legacyHandoverPayloads,
  parseLegacyV30Handoff,
  type LegacyV30HandoffInput,
} from "#backcompat/v30-handoff/index.js";
import type {
  DeliverHookPayload,
  DeliverPayload,
  SessionAuthContext,
  SessionCommand,
} from "#channel/types.js";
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
  type ChannelBindingRecord,
} from "#hosts/fenced/session-record.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import { userPartsOf } from "#hosts/runtime/delivery.js";
import { workflowCallbacks } from "#hosts/runtime/workflow-host.js";
import { deriveEveWorldActorQueueNamespace } from "#hosts/world/queue-namespace.js";
import {
  ContinuationAliasConflictError,
  createRunIo,
  isSuperseded,
  mintWorldRunId,
  requireFencedWorld,
  type MailboxEntry,
  type RunHandle,
  type RunIo,
  type WorldSessionRecord,
} from "#hosts/world/world-actor-io.js";
import type { WorldEventCreate, WorldPort } from "#hosts/world/world-port.js";
import { resolveInstalledOrDefaultWorld } from "#hosts/world/world-resolve.js";
import { recordCodeUpgradeCompleted, writeCodeUpgradeState } from "#kernel/upgrade.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { normalizeEveAttributes } from "#shared/normalize-attributes.js";
import { isHookNotFound, isRunNotFound } from "#shared/run-errors.js";
import {
  SESSION_INBOX_SESSION_ID_METADATA_KEY,
  sessionInboxHookToken,
} from "#shared/session-inbox-address.js";
import { createUlid } from "#shared/ulid.js";

export const LEGACY_SESSION_ALIAS_PREFIX = "legacy-session:";

const HANDOFF_LEASE_PREFIX = "eve:handoff:lease:";
const utf8 = new TextEncoder();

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
  | { readonly adopted: false; readonly reason: "attempt-fenced" | "unsupported-checkpoint" };

interface AddressedMailboxEntry {
  readonly entry: MailboxEntry;
  readonly resumeId: string;
}

type ExtendedWorldEventCreate =
  | WorldEventCreate
  | {
      readonly correlationId: string;
      readonly eventData: {
        readonly force?: true;
        readonly metadata?: Uint8Array;
        readonly token: string;
      };
      readonly eventType: "hook_created";
      readonly specVersion: number;
    }
  | {
      readonly correlationId: string;
      readonly eventType: "hook_disposed";
      readonly specVersion: number;
    };

type ExtendedEventCreator = (
  runId: string,
  data: ExtendedWorldEventCreate,
  params?: Parameters<WorldPort["events"]["create"]>[2],
) => ReturnType<WorldPort["events"]["create"]>;

function isErrorNamed(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
}

function supportsHookForceClaim(world: WorldPort): boolean {
  const caps = world.capabilities as { readonly hookForceClaim?: unknown } | undefined;
  return caps?.hookForceClaim === true;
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

function extractAdoptedChannelBinding(
  serializedContext: Readonly<Record<string, unknown>>,
  auth: SessionAuthContext | null,
  continuationToken: string,
): ChannelBindingRecord | undefined {
  const raw = serializedContext["eve.channel"];
  if (!isObject(raw) || typeof raw.kind !== "string" || raw.kind.length === 0) {
    return undefined;
  }
  const state = isObject(raw.state) ? (raw.state as JsonObject) : {};
  if ((raw.kind === "http" || raw.kind === "schedule") && Object.keys(state).length === 0) {
    return undefined;
  }
  return {
    auth,
    channelKey: raw.kind,
    continuationToken,
    dispatchedSeq: -1,
    state,
  };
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
  fallbackDeliveryId: string,
): AddressedMailboxEntry {
  const deliveryId = envelope.idempotencyKey ?? fallbackDeliveryId;
  const answers: SubmittedAnswer[] | undefined =
    body.answers !== undefined && body.answers.length > 0
      ? body.answers.map((answer, answerIndex) => ({
          deliveryId,
          interactionId: answer.interactionId,
          ...(answer.optionId !== undefined && { optionId: answer.optionId }),
          responder: envelope.auth ?? body.auth ?? null,
          responseId: `r_${deliveryId}_${answerIndex}`,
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
  return {
    entry: { input: toPendingDelivery(stepInput), kind: "input" },
    resumeId: deliveryId,
  };
}

function collectMailboxEntries(
  sessionId: string,
  rawBuffered: unknown,
  delivery: DeliverHookPayload | undefined,
): readonly AddressedMailboxEntry[] {
  const entries: AddressedMailboxEntry[] = [];
  const nextFallbackId = () => `handover:${sessionId}:${entries.length}`;
  for (const payload of collectBufferedPayloads(rawBuffered, delivery)) {
    if (payload.kind === "cancel") {
      const id = nextFallbackId();
      entries.push({
        entry: {
          kind: "cancel",
          ...(typeof payload.turnId === "string" && { turnId: payload.turnId }),
        },
        resumeId: id,
      });
    } else if (payload.kind === "clear") {
      const controlId = nextFallbackId();
      entries.push({
        entry: { control: "clear", controlId, kind: "control" },
        resumeId: controlId,
      });
    } else if (payload.kind === "compact") {
      const controlId = nextFallbackId();
      entries.push({
        entry: { control: "compact", controlId, kind: "control" },
        resumeId: controlId,
      });
    } else if (payload.kind === "reset") {
      const controlId = nextFallbackId();
      entries.push({
        entry: {
          control: {
            kind: "end",
            ...(payload.reason !== undefined && { reason: payload.reason }),
          },
          controlId,
          kind: "control",
        },
        resumeId: controlId,
      });
    } else if (payload.kind === "send") {
      const fallbackId = payload.delivery?.deliveryId ?? nextFallbackId();
      entries.push(buildInputEntry(payload.payload, payload, fallbackId));
    } else if (payload.kind === "deliver") {
      for (const body of payload.payloads) {
        entries.push(buildInputEntry(body, payload, nextFallbackId()));
      }
    }
  }
  return entries;
}

async function resumeActivationHook(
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
    if (isHookNotFound(error)) return;
    throw error;
  }
}

async function writeInBandHookEvent(
  world: WorldPort,
  io: RunIo,
  handle: RunHandle,
  event: ExtendedWorldEventCreate,
): Promise<{ readonly conflictRunId?: string; readonly ok: boolean }> {
  const createEvent = world.events.create as ExtendedEventCreator;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const view = await io.load(handle);
    try {
      const result = await createEvent(handle.runId, event, {
        eventCount: view.cursor.knownSeq,
        expectedSeqInBand: view.cursor.seqInBand,
        inBand: true,
      });
      if (result.event?.eventType === "hook_conflict") {
        const conflicting = result.event.eventData?.conflictingRunId;
        if (conflicting === handle.runId) return { ok: true };
        return {
          ...(typeof conflicting === "string" && { conflictRunId: conflicting }),
          ok: false,
        };
      }
      return { ok: true };
    } catch (error) {
      if (isSuperseded(error)) continue;
      if (isErrorNamed(error, "EntityConflictError")) return { ok: true };
      if (isErrorNamed(error, "HookConflictError")) {
        const conflicting = (error as { readonly conflictingRunId?: unknown }).conflictingRunId;
        if (conflicting === handle.runId) return { ok: true };
        return {
          ...(typeof conflicting === "string" && { conflictRunId: conflicting }),
          ok: false,
        };
      }
      throw error;
    }
  }
  throw new Error(`WorldActor could not write "${event.eventType}" event after retries.`);
}

async function claimHandoffLease(
  world: WorldPort,
  io: RunIo,
  handle: RunHandle,
  attemptKey: string,
  specVersion: number,
): Promise<boolean> {
  const leaseToken = `${HANDOFF_LEASE_PREFIX}${attemptKey}`;
  const outcome = await writeInBandHookEvent(world, io, handle, {
    correlationId: `hook_${createUlid()}`,
    eventData: { token: leaseToken },
    eventType: "hook_created",
    specVersion,
  });
  return outcome.ok;
}

async function takeoverLegacyInboxHooks(
  world: WorldPort,
  io: RunIo,
  handle: RunHandle,
  sessionId: string,
  hookTokens: readonly string[],
  specVersion: number,
): Promise<void> {
  const metadata = utf8.encode(
    JSON.stringify({ [SESSION_INBOX_SESSION_ID_METADATA_KEY]: sessionId }),
  );
  const forceSupported = supportsHookForceClaim(world);
  for (const logicalToken of hookTokens) {
    const physicalToken = sessionInboxHookToken(logicalToken);
    const holder = await world.hooks.getByToken(physicalToken).catch((error: unknown) => {
      if (isHookNotFound(error)) return undefined;
      throw error;
    });
    if (holder === undefined) continue;
    let hookIdToDispose: string | undefined;
    if (holder.runId === handle.runId) {
      hookIdToDispose = holder.hookId;
    } else {
      const correlationId = `hook_${createUlid()}`;
      const claimed = await writeInBandHookEvent(world, io, handle, {
        correlationId,
        eventData: {
          force: true,
          metadata,
          token: physicalToken,
        },
        eventType: "hook_created",
        specVersion,
      });
      if (!claimed.ok) {
        if (!forceSupported) continue;
        throw new Error(
          `Could not force-claim legacy hook "${physicalToken}" from run "${claimed.conflictRunId ?? holder.runId}".`,
        );
      }
      hookIdToDispose = correlationId;
    }
    if (hookIdToDispose !== undefined) {
      await writeInBandHookEvent(world, io, handle, {
        correlationId: hookIdToDispose,
        eventType: "hook_disposed",
        specVersion,
      }).catch((error: unknown) => {
        if (isHookNotFound(error) || isErrorNamed(error, "EntityConflictError")) return;
        throw error;
      });
    }
  }
}

export async function adoptLegacyV30SessionIntoWorldActorStep(
  input: LegacyV30HandoffInput,
  options: AdoptLegacyV30Options = {},
): Promise<AdoptLegacyV30Result> {
  const parsed = parseLegacyV30Handoff(input);
  if (parsed === undefined) {
    await resumeActivationHook(
      input.activationToken,
      {
        kind: "incompatible",
        payloads: [],
        reason: "checkpoint-version",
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
    let adoptedRunId = await io.resolveContinuationAlias(legacyAlias);
    let handle: RunHandle;
    let seededIdleTimeoutAt: number | undefined;

    if (adoptedRunId === undefined) {
      if (parsed.attemptKey !== undefined) {
        const leaseHolder = await world.hooks
          .getByToken(`${HANDOFF_LEASE_PREFIX}${parsed.attemptKey}`)
          .catch((error: unknown) => {
            if (isHookNotFound(error)) return undefined;
            throw error;
          });
        if (leaseHolder !== undefined) {
          return { adopted: false, reason: "attempt-fenced" };
        }
      }

      const oldRun = await world.runs
        .get(parsed.sessionId, { resolveData: "none" })
        .catch((error: unknown) => {
          if (isRunNotFound(error)) return undefined;
          throw error;
        });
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
        if (key === "eve.agent" || key === "eve.channel" || key === "eve.compiledArtifacts") {
          continue;
        }
        mergedContext[key] = value;
      }
      if (parsed.capabilities !== undefined) {
        mergedContext["eve.capabilities"] = parsed.capabilities;
      }
      const contextSlice = splitSessionContext(mergedContext);
      const continuationToken =
        parsed.continuationTokens[0] ??
        (durableSession.continuationToken.length > 0
          ? durableSession.continuationToken
          : `actor:${newRunId}`);
      const channel = extractAdoptedChannelBinding(
        parsed.serializedContext,
        contextSlice.auth?.current ?? null,
        continuationToken,
      );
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
      seededIdleTimeoutAt = idleTimeoutAt;
      const record: WorldSessionRecord = {
        ...createInitialSessionRecord(newRunId, ts, {
          ...(durableSession.rootSessionId !== undefined && {
            rootSessionId: durableSession.rootSessionId,
          }),
        }),
        ...contextSlice,
        ...(agentKey !== undefined && { agentKey }),
        ...(channel !== undefined && { channel }),
        compaction: durableSession.compaction ?? {},
        continuationToken,
        ...(parsed.admittedDeliveryKeys.length > 0 && {
          deliveredIds: [...parsed.admittedDeliveryKeys],
        }),
        ...(idleTimeoutAt !== undefined && { idleTimeoutAt, wakeAt: idleTimeoutAt }),
        ...(durableSession.outputSchema !== undefined && {
          outputSchema: durableSession.outputSchema,
        }),
        state: upgradedState,
      };

      const candidateHandle = await io.seedSession(newRunId, record, {
        createOptions: {
          attributes,
          fresh: true,
          runId: newRunId,
        },
        history: normalizeAdoptedHistory(parsed.history),
      });

      try {
        await io.bindContinuationAlias(newRunId, legacyAlias);
        adoptedRunId = newRunId;
        handle = candidateHandle;
      } catch (error) {
        if (error instanceof ContinuationAliasConflictError) {
          await io.completeRun(candidateHandle, "completed").catch(() => undefined);
          const winner = await io.resolveContinuationAlias(legacyAlias);
          if (winner !== undefined) {
            adoptedRunId = winner;
            const winnerHandle = await io.open(winner, false);
            if (winnerHandle === undefined) {
              throw new Error(`Adopted WorldActor run "${winner}" could not be opened.`);
            }
            handle = winnerHandle;
            seededIdleTimeoutAt = undefined;
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
    } else {
      const existingHandle = await io.open(adoptedRunId, false);
      if (existingHandle === undefined) {
        throw new Error(`Adopted WorldActor run "${adoptedRunId}" could not be opened.`);
      }
      handle = existingHandle;
    }

    for (const token of parsed.continuationTokens) {
      await io.bindContinuationAlias(adoptedRunId, token);
    }

    const mailboxEntries = collectMailboxEntries(
      parsed.sessionId,
      parsed.bufferedPayloads,
      parsed.delivery,
    );
    for (const { entry, resumeId } of mailboxEntries) {
      await io.post(handle, entry, resumeId);
    }

    if (mailboxEntries.length > 0) {
      await io.enqueue(
        handle,
        {
          ...(agentKey !== undefined && { agentKey }),
          eve: 1,
          reason: "handover",
          sessionId: adoptedRunId,
        },
        { idempotencyKey: `handover:${handle.runId}:${parsed.sessionId}` },
      );
    } else {
      const effectiveIdleTimeoutAt =
        seededIdleTimeoutAt ??
        (await io.load(handle)).record?.idleTimeoutAt ??
        parsed.timeoutDeadline?.getTime();
      if (effectiveIdleTimeoutAt !== undefined) {
        const delaySeconds = Math.min(
          23 * 60 * 60,
          Math.max(0, Math.ceil((effectiveIdleTimeoutAt - Date.now()) / 1000)),
        );
        await io.enqueue(
          handle,
          {
            ...(agentKey !== undefined && { agentKey }),
            eve: 1,
            reason: "alarm",
            sessionId: adoptedRunId,
            wakeAt: effectiveIdleTimeoutAt,
          },
          {
            delaySeconds,
            idempotencyKey: `wake:${handle.runId}:${effectiveIdleTimeoutAt}`,
          },
        );
      }
    }

    const leaseOwned =
      parsed.attemptKey === undefined
        ? true
        : await claimHandoffLease(world, io, handle, parsed.attemptKey, specVersion);
    if (leaseOwned) {
      await takeoverLegacyInboxHooks(
        world,
        io,
        handle,
        parsed.sessionId,
        parsed.hookTokens,
        specVersion,
      );
    }

    return { adopted: true, runId: adoptedRunId, sessionId: adoptedRunId };
  } finally {
    await resolvedWorld.release?.();
  }
}
