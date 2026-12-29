import {
  legacyHandoverPayloads,
  parseLegacyV30Handoff,
  type LegacyV30HandoffInput,
} from "#backcompat/v30-handoff/index.js";
import type { DeliverHookPayload, SessionAuthContext } from "#channel/types.js";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_STREAM_VERSION_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { readBundledCompiledArtifacts } from "#execution/session/runtime-artifacts-source.js";
import type { SessionInboxPayload } from "#execution/session-inbox/inbox.js";
import { isUserModelMessage, type HarnessModelMessage } from "#harness/messages.js";
import {
  createInitialSessionRecord,
  splitSessionContext,
  type ChannelBindingRecord,
} from "#hosts/fenced/session-record.js";
import { resolveInstalledEveVersion } from "#hosts/runtime/step-lifecycle.js";
import { workflowCallbacks } from "#hosts/runtime/workflow-host.js";
import { deriveEveWorldActorQueueNamespace } from "#hosts/world/queue-namespace.js";
import {
  ContinuationAliasConflictError,
  createRunIo,
  isSuperseded,
  mintWorldRunId,
  requireFencedWorld,
  WORKFLOW_NAME,
  type RunHandle,
  type RunIo,
  type WorldSessionRecord,
} from "#hosts/world/world-actor-io.js";
import {
  createLegacyV30ExternalHookDecoder,
  translateInboxPayloadsToMailbox,
  type AddressedMailboxEntry,
} from "./wire-codec.js";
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
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#shared/session-inbox-address.js";
import { createUlid } from "#shared/ulid.js";

export const LEGACY_SESSION_ALIAS_PREFIX = "legacy-session:";

const HANDOFF_LEASE_PREFIX = "eve:handoff:lease:";
const HANDOFF_BOOT_DEADLINE_MS = 60_000;
const HANDOVER_DRAIN_WAKE_DELAY_SECONDS = 2;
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

function importedDeliveredIds(keys: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  for (const key of keys) {
    if (key.length === 0) continue;
    seen.add(key);
    if (!key.startsWith("ik:")) {
      seen.add(`ik:${key}`);
    }
  }
  return [...seen];
}

function collectMailboxEntries(
  sessionId: string,
  rawBuffered: unknown,
  delivery: DeliverHookPayload | undefined,
): readonly AddressedMailboxEntry[] {
  let index = 0;
  return translateInboxPayloadsToMailbox(collectBufferedPayloads(rawBuffered, delivery), () => {
    const id = `handover:${sessionId}:${index}`;
    index += 1;
    return id;
  });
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
  if (outcome.ok) return true;
  if (outcome.conflictRunId !== undefined) return outcome.conflictRunId === handle.runId;
  const holder = await world.hooks.getByToken(leaseToken).catch((error: unknown) => {
    if (isHookNotFound(error)) return undefined;
    throw error;
  });
  return holder?.runId === handle.runId;
}

async function openAndClaimAdoptedRun(
  world: WorldPort,
  io: RunIo,
  runId: string,
  attemptKey: string | undefined,
  specVersion: number,
): Promise<RunHandle | undefined> {
  const handle = await io.open(runId, false);
  if (handle === undefined) {
    throw new Error(`Adopted WorldActor run "${runId}" could not be opened.`);
  }
  if (attemptKey !== undefined) {
    const leaseClaimed = await claimHandoffLease(world, io, handle, attemptKey, specVersion);
    if (!leaseClaimed) return undefined;
  }
  return handle;
}

async function recoverLeasedWorldActorRun(
  world: WorldPort,
  io: RunIo,
  holderRunId: string,
  legacyAlias: string,
  attemptKey: string,
  specVersion: number,
): Promise<{ readonly handle: RunHandle; readonly runId: string } | undefined> {
  const holderRun = await world.runs
    .get(holderRunId, { resolveData: "none" })
    .catch((error: unknown) => {
      if (isRunNotFound(error)) return undefined;
      throw error;
    });
  const holderWorkflowName = (holderRun as { readonly workflowName?: unknown } | undefined)
    ?.workflowName;
  if (holderWorkflowName !== WORKFLOW_NAME) return undefined;
  const recoveredHandle = await io.open(holderRunId, false);
  if (recoveredHandle === undefined) return undefined;
  try {
    await io.bindContinuationAlias(holderRunId, legacyAlias);
    return { handle: recoveredHandle, runId: holderRunId };
  } catch (error) {
    if (!(error instanceof ContinuationAliasConflictError)) throw error;
    const winner = await io.resolveContinuationAlias(legacyAlias);
    if (winner === undefined) throw error;
    const winnerHandle = await openAndClaimAdoptedRun(world, io, winner, attemptKey, specVersion);
    if (winnerHandle === undefined) return undefined;
    return { handle: winnerHandle, runId: winner };
  }
}

async function takeoverLegacyInboxHooks(
  world: WorldPort,
  io: RunIo,
  handle: RunHandle,
  sessionId: string,
  hookTokens: readonly string[],
  specVersion: number,
): Promise<boolean> {
  const metadata = utf8.encode(
    JSON.stringify({ [SESSION_INBOX_SESSION_ID_METADATA_KEY]: sessionId }),
  );
  const stableToken = sessionCommandHookToken(sessionId);
  const forceSupported = supportsHookForceClaim(world);
  let claimedStableHook = false;
  for (const logicalToken of hookTokens) {
    const isStable = logicalToken === stableToken;
    const physicalToken = sessionInboxHookToken(logicalToken);
    const holder = await world.hooks.getByToken(physicalToken).catch((error: unknown) => {
      if (isHookNotFound(error)) return undefined;
      throw error;
    });
    if (holder === undefined) continue;
    let hookIdToDispose: string | undefined;
    if (holder.runId === handle.runId) {
      if (isStable) {
        claimedStableHook = true;
      } else {
        hookIdToDispose = holder.hookId;
      }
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
      if (isStable) {
        claimedStableHook = true;
      } else {
        hookIdToDispose = correlationId;
      }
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
  return claimedStableHook;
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
        decodeExternalHookPayload: createLegacyV30ExternalHookDecoder(world),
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
      let recoveredLease: { readonly handle: RunHandle; readonly runId: string } | undefined;
      if (parsed.attemptKey !== undefined) {
        const leaseHolder = await world.hooks
          .getByToken(`${HANDOFF_LEASE_PREFIX}${parsed.attemptKey}`)
          .catch((error: unknown) => {
            if (isHookNotFound(error)) return undefined;
            throw error;
          });
        if (leaseHolder !== undefined) {
          recoveredLease = await recoverLeasedWorldActorRun(
            world,
            io,
            leaseHolder.runId,
            legacyAlias,
            parsed.attemptKey,
            specVersion,
          );
          if (recoveredLease === undefined) {
            return { adopted: false, reason: "attempt-fenced" };
          }
        }
      }

      if (recoveredLease !== undefined) {
        adoptedRunId = recoveredLease.runId;
        handle = recoveredLease.handle;
      } else {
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
        const deliveredIds = importedDeliveredIds(parsed.admittedDeliveryKeys);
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
          ...(deliveredIds.length > 0 && { deliveredIds }),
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

        let leasedRecovered: { readonly handle: RunHandle; readonly runId: string } | undefined;
        if (parsed.attemptKey !== undefined) {
          const leaseClaimed = await claimHandoffLease(
            world,
            io,
            candidateHandle,
            parsed.attemptKey,
            specVersion,
          );
          if (!leaseClaimed) {
            await io.completeRun(candidateHandle, "completed").catch(() => undefined);
            const leaseHolder = await world.hooks
              .getByToken(`${HANDOFF_LEASE_PREFIX}${parsed.attemptKey}`)
              .catch((error: unknown) => {
                if (isHookNotFound(error)) return undefined;
                throw error;
              });
            leasedRecovered =
              leaseHolder !== undefined
                ? await recoverLeasedWorldActorRun(
                    world,
                    io,
                    leaseHolder.runId,
                    legacyAlias,
                    parsed.attemptKey,
                    specVersion,
                  )
                : undefined;
            if (leasedRecovered === undefined) {
              return { adopted: false, reason: "attempt-fenced" };
            }
          }
        }

        if (leasedRecovered !== undefined) {
          adoptedRunId = leasedRecovered.runId;
          handle = leasedRecovered.handle;
          seededIdleTimeoutAt = undefined;
        } else {
          try {
            await io.bindContinuationAlias(newRunId, legacyAlias);
            adoptedRunId = newRunId;
            handle = candidateHandle;
          } catch (error) {
            if (error instanceof ContinuationAliasConflictError) {
              await io.completeRun(candidateHandle, "completed").catch(() => undefined);
              const winner = await io.resolveContinuationAlias(legacyAlias);
              if (winner !== undefined) {
                const winnerHandle = await openAndClaimAdoptedRun(
                  world,
                  io,
                  winner,
                  parsed.attemptKey,
                  specVersion,
                );
                if (winnerHandle === undefined) {
                  return { adopted: false, reason: "attempt-fenced" };
                }
                adoptedRunId = winner;
                handle = winnerHandle;
                seededIdleTimeoutAt = undefined;
              } else {
                throw error;
              }
            } else {
              throw error;
            }
          }
        }
      }
    } else {
      const existingHandle = await openAndClaimAdoptedRun(
        world,
        io,
        adoptedRunId,
        parsed.attemptKey,
        specVersion,
      );
      if (existingHandle === undefined) {
        return { adopted: false, reason: "attempt-fenced" };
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

    const claimedStableHook = await takeoverLegacyInboxHooks(
      world,
      io,
      handle,
      parsed.sessionId,
      parsed.hookTokens,
      specVersion,
    );
    if (claimedStableHook) {
      const drainUntil = Date.now() + HANDOFF_BOOT_DEADLINE_MS;
      await io.cas(handle, (existing) => {
        if (
          existing === undefined ||
          existing.handoverDrainUntil !== undefined ||
          io.isHandoverFinalized(handle)
        ) {
          return { kind: "done", result: undefined };
        }
        return {
          kind: "write",
          record: { ...existing, handoverDrainUntil: drainUntil },
          result: undefined,
        };
      });
      await io.enqueue(
        handle,
        {
          ...(agentKey !== undefined && { agentKey }),
          eve: 1,
          reason: "handover",
          sessionId: adoptedRunId,
        },
        {
          delaySeconds: HANDOVER_DRAIN_WAKE_DELAY_SECONDS,
          idempotencyKey: `handover-drain:${handle.runId}:${parsed.sessionId}`,
        },
      );
    }

    return { adopted: true, runId: adoptedRunId, sessionId: adoptedRunId };
  } finally {
    await resolvedWorld.release?.();
  }
}
