import {
  readPendingHistory,
  toImportedHistoryMessages,
} from "#execution/session/pending-history.js";
import { attachClientContext } from "#shared/client-context.js";
import { pickTurnDeliveryFields } from "#shared/delivery.js";
import { readHitlState } from "#harness/hitl/index.js";
import type {
  AuthorizationCallbackInput,
  HarnessSession,
  HarnessStepInput,
} from "#harness/types.js";
import type { ActorAccepted, FencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { parseEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { Delivery } from "#shared/delivery.js";
import { attachInputText } from "#shared/input-text.js";
import type { ChildSessionReader, SessionStreamOptions } from "#shared/session.js";
import { sha256HexAsync } from "#shared/sha256.js";
import {
  buildSnapshot,
  createControlDelivery,
  createIgnoredDelivery,
  createTrackedDelivery,
  userPartsOf,
} from "./delivery.js";
import { constantTimeEqual } from "./http-security.js";
import {
  SessionNotActiveError,
  unwrapAgent,
  type ReadRecordOptions,
  type RuntimeStepDeliveryInput,
  type StrategyInit,
} from "./internal.js";
import type { RuntimeAgentInput, RuntimeSessionHandle } from "./types.js";

const DEFAULT_AGENT_KEY = "\u0000";

export interface StrategyPendingEntry {
  readonly row: { readonly interactionId: string };
  readonly runtime: FencedActorRuntime;
  readonly sessionId: string;
  readonly targetInteractionId?: string;
}

export interface StrategyActorRuntime extends FencedActorRuntime {
  pending(sessionId: string): Promise<readonly StrategyPendingEntry[]>;
}

export function importRuntimePendingHistory(
  state: HarnessSession["state"],
  input: HarnessStepInput,
): HarnessStepInput {
  const pending = readPendingHistory(state);
  if (pending.length === 0) return input;
  const importedPending = toImportedHistoryMessages(pending);
  const nextHistory = [...pending, ...(input.history ?? [])];
  const deliveries =
    input.deliveries !== undefined && input.deliveries.length > 0
      ? input.deliveries.map((entry, index) =>
          index === 0
            ? {
                ...entry,
                history: [...importedPending, ...(entry.history ?? [])],
              }
            : entry,
        )
      : input.deliveries;
  return {
    ...input,
    ...(deliveries !== undefined && { deliveries }),
    history: nextHistory,
  };
}

export function agentIdentity(agent: RuntimeAgentInput | undefined): {
  readonly agentId: string;
  readonly agentName?: string;
} {
  if (agent === undefined) return { agentId: "agent" };
  const loaded = unwrapAgent(agent);
  if (!("model" in loaded)) return { agentId: loaded.id, agentName: loaded.name };
  return { agentId: "agent" };
}

export function createInflightTracker(extraWaitUntil?: (promise: Promise<unknown>) => void) {
  const inflight = new Set<Promise<unknown>>();
  return {
    allSettled: () => Promise.allSettled(inflight),
    track<T>(promise: Promise<T>, waitUntil?: (p: Promise<unknown>) => void): Promise<T> {
      inflight.add(promise);
      const settled = promise.finally(() => inflight.delete(promise));
      settled.catch(() => undefined);
      waitUntil?.(settled);
      extraWaitUntil?.(settled);
      return promise;
    },
  };
}

const MAX_CACHED_RUNTIMES = 256;

export function createAgentRuntimeCache<TRuntime>(
  init: StrategyInit,
  keyForSession: (sessionId: string) => string,
  build: (agent: RuntimeAgentInput) => Promise<TRuntime> | TRuntime,
) {
  const runtimes = new Map<string, Promise<TRuntime>>();

  return {
    clear() {
      runtimes.clear();
    },
    forget(sessionId: string) {
      if (init.agent === undefined) {
        runtimes.delete(keyForSession(sessionId));
      }
    },
    runtimeFor(sessionId: string): Promise<TRuntime> {
      const scopeKey = keyForSession(sessionId);
      const cacheKey = init.agent !== undefined ? DEFAULT_AGENT_KEY : scopeKey;
      const cached = runtimes.get(cacheKey);
      if (cached !== undefined) {
        runtimes.delete(cacheKey);
        runtimes.set(cacheKey, cached);
        return cached;
      }
      const created = (async () => {
        const resolved = init.agent !== undefined ? init.agent : await init.resolveAgent!(scopeKey);
        return await build(resolved);
      })();
      created.catch(() => {
        if (runtimes.get(cacheKey) === created) runtimes.delete(cacheKey);
      });
      while (runtimes.size >= MAX_CACHED_RUNTIMES) {
        const oldest = runtimes.keys().next().value;
        if (oldest === undefined) break;
        runtimes.delete(oldest);
      }
      runtimes.set(cacheKey, created);
      return created;
    },
  };
}

export function createChildSessionReader(
  openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>,
): (target: { readonly data: { readonly sessionId: string } } | string) => ChildSessionReader {
  const readerOf = (
    target: { readonly data: { readonly sessionId: string } } | string,
  ): ChildSessionReader => {
    const childId = typeof target === "string" ? target : target.data.sessionId;
    return {
      agent: readerOf,
      id: childId,
      stream: (streamOptions) => openStream(childId, streamOptions),
    };
  };
  return readerOf;
}

async function awaitAcceptance(
  accepted: Promise<void>,
  drivePromise: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted === true) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (signal === undefined) {
    await Promise.race([accepted, drivePromise]);
    return;
  }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([accepted, drivePromise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function acceptedStartIndex(
  deliveryId: string | undefined,
  info: ActorAccepted | undefined,
): number | undefined {
  if (deliveryId === undefined) return info?.nextLineSeq;
  return info?.duplicate === false ? (info.nextLineSeq ?? 0) : 0;
}

export async function deliverRuntimeStepInput<TActor extends StrategyActorRuntime>(options: {
  readonly sessionId: string;
  readonly input: RuntimeStepDeliveryInput;
  readonly runtimeFor: (sessionId: string) => Promise<TActor>;
  readonly streamEvents: (
    sessionId: string,
    streamOptions?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>;
  readonly track: <T>(
    promise: Promise<T>,
    waitUntil?: (promise: Promise<unknown>) => void,
  ) => Promise<T>;
}): Promise<Delivery> {
  const { input, runtimeFor, sessionId, streamEvents, track } = options;
  if (input.signal?.aborted === true) {
    throw input.signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const deliveryId = input.deliveryId ?? `d_${crypto.randomUUID()}`;
  const rt = await runtimeFor(sessionId);
  let acceptedInfo: ActorAccepted | undefined;
  let resolveAccepted!: () => void;
  const accepted = new Promise<void>((resolve) => {
    resolveAccepted = resolve;
  });
  if (input.answers !== undefined && input.answers.length > 0) {
    const pending = await rt.pending(sessionId);
    const targets = new Set<string>();
    const primary = pending.find(
      (entry) => entry.row.interactionId === input.answers![0]!.interactionId,
    );
    const targetSessionId = primary?.sessionId ?? sessionId;
    const targetRuntime = primary?.runtime ?? rt;
    const mappedAnswers = input.answers.map((answer) => {
      const match = pending.find((entry) => entry.row.interactionId === answer.interactionId);
      targets.add(match?.sessionId ?? sessionId);
      return {
        deliveryId,
        interactionId: match?.targetInteractionId ?? answer.interactionId,
        ...(answer.optionId !== undefined && { optionId: answer.optionId }),
        responder: input.auth ?? null,
        responseId: `r_${crypto.randomUUID()}`,
        ...(answer.text !== undefined && { text: answer.text }),
      };
    });
    if (targets.size > 1) {
      throw new Error(
        `session.respond() cannot mix answers targeting different sessions (${[...targets].join(", ")}). Call session.respond() separately per target session.`,
      );
    }
    const drivePromise = track(
      targetRuntime
        .deliver(
          targetSessionId,
          attachClientContext(
            {
              answers: mappedAnswers,
              auth: input.auth ?? null,
              deliveries: [{ deliveryId, parts: [] }],
              ...(input.outputSchema !== undefined && { outputSchema: input.outputSchema }),
              ...(input.preserveAuthAttributes !== undefined && {
                preserveAuthAttributes: input.preserveAuthAttributes,
              }),
            },
            input.clientContext,
          ),
          {
            ...(targetSessionId === sessionId &&
              input.channelMeta !== undefined && { channelMeta: input.channelMeta }),
            ...(input.idempotencyKey !== undefined && { idempotencyKey: input.idempotencyKey }),
            ...(input.requireExisting === true && { requireExisting: true }),
            ...(targetSessionId === sessionId &&
              input.userStatePatch !== undefined && { userStatePatch: input.userStatePatch }),
            onAccepted(info) {
              acceptedInfo = info;
              resolveAccepted();
            },
          },
        )
        .then(async (res) => {
          if (res.duplicate === true && res.status === "running") {
            await targetRuntime.wake(targetSessionId);
          }
          return res;
        }),
      input.waitUntil,
    );
    await awaitAcceptance(accepted, drivePromise, input.signal);
    if (acceptedInfo?.sessionNotActive === true) {
      throw new SessionNotActiveError(targetSessionId);
    }
    if (acceptedInfo?.duplicateWithDifferentId === true) {
      return createIgnoredDelivery(targetSessionId, deliveryId);
    }
    const startIndex = acceptedStartIndex(input.deliveryId, acceptedInfo) ?? 0;
    return createTrackedDelivery({
      deliveryId,
      drivePromise,
      openStream: (streamOptions) => streamEvents(targetSessionId, streamOptions),
      sessionId: targetSessionId,
      startIndex,
    });
  }
  const stepPayload = attachClientContext(
    attachInputText(
      {
        ...(input.auth !== undefined && { auth: input.auth }),
        ...(input.context !== undefined && input.context.length > 0 && { context: input.context }),
        deliveries: [
          {
            deliveryId,
            ...(input.history !== undefined &&
              input.history.length > 0 && { history: toImportedHistoryMessages(input.history) }),
            parts: input.message !== undefined ? userPartsOf(input.message) : [],
            ...(input.reply === true && { reply: true as const }),
          },
        ],
        ...(input.history !== undefined && input.history.length > 0 && { history: input.history }),
        ...(input.initiator !== undefined && { initiator: input.initiator }),
        ...(input.message !== undefined && { message: input.message }),
        ...pickTurnDeliveryFields(input),
        ...(input.preserveAuthAttributes !== undefined && {
          preserveAuthAttributes: input.preserveAuthAttributes,
        }),
        ...(input.principalPolicy !== undefined && { principalPolicy: input.principalPolicy }),
        ...(input.steeredBy !== undefined &&
          input.steeredBy.length > 0 && { steeredBy: input.steeredBy }),
        ...(input.toolStubs !== undefined && { toolStubs: input.toolStubs as never }),
        ...(input.typedAnswers === false && { typedAnswers: false as const }),
        ...(input.uploadPolicy !== undefined && { uploadPolicy: input.uploadPolicy }),
      },
      input.inputText,
    ),
    input.clientContext,
  );
  const drivePromise = track(
    rt
      .deliver(sessionId, stepPayload, {
        ...(input.channelMeta !== undefined && { channelMeta: input.channelMeta }),
        ...(input.idempotencyKey !== undefined && { idempotencyKey: input.idempotencyKey }),
        ...(input.knownNew === true && { knownNew: true }),
        ...(input.requireExisting === true && { requireExisting: true }),
        ...(input.userStatePatch !== undefined && { userStatePatch: input.userStatePatch }),
        onAccepted(info) {
          acceptedInfo = info;
          resolveAccepted();
        },
      })
      .then(async (res) => {
        if (res.duplicate === true && res.status === "running") {
          await rt.wake(sessionId);
        }
        return res;
      }),
    input.waitUntil,
  );
  await awaitAcceptance(accepted, drivePromise, input.signal);
  if (acceptedInfo?.sessionNotActive === true) {
    throw new SessionNotActiveError(sessionId);
  }
  if (acceptedInfo?.duplicateWithDifferentId === true) {
    return createIgnoredDelivery(sessionId, deliveryId);
  }
  const startIndex = acceptedStartIndex(input.deliveryId, acceptedInfo) ?? 0;
  return createTrackedDelivery({
    deliveryId,
    drivePromise,
    openStream: (streamOptions) => streamEvents(sessionId, streamOptions),
    sessionId,
    startIndex,
  });
}

export function createStrategySessionHandle<TRuntime extends StrategyActorRuntime>(deps: {
  readonly afterCancel?: (rt: TRuntime, sessionId: string) => Promise<unknown>;
  readonly afterEnd?: (sessionId: string) => void;
  readonly beforeEnd?: (rt: TRuntime, sessionId: string) => Promise<unknown>;
  readonly fallbackStartIndex: (sessionId: string, rt: TRuntime) => Promise<number>;
  readonly openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>;
  readonly runtimeFor: (sessionId: string) => Promise<TRuntime>;
  readonly sessionId: string;
  readonly startIndexForControl: (sessionId: string, rt: TRuntime) => Promise<number>;
  readonly track: <T>(promise: Promise<T>, waitUntil?: (p: Promise<unknown>) => void) => Promise<T>;
}): RuntimeSessionHandle {
  const {
    afterCancel,
    afterEnd,
    beforeEnd,
    fallbackStartIndex,
    openStream: openStreamFor,
    runtimeFor,
    sessionId,
    startIndexForControl,
    track,
  } = deps;

  const getRuntime = () => runtimeFor(sessionId);
  const openStream = (opts?: SessionStreamOptions) => openStreamFor(sessionId, opts);
  const readerOf = createChildSessionReader(openStreamFor);

  const assertNotAborted = (signal: AbortSignal | undefined) => {
    if (signal?.aborted === true) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
  };

  const runControl = async (
    signal: AbortSignal | undefined,
    waitUntil: ((p: Promise<unknown>) => void) | undefined,
    sessionEnded: boolean,
    exec: (rt: TRuntime, deliveryId: string) => Promise<void>,
  ) => {
    assertNotAborted(signal);
    const deliveryId = `d_${crypto.randomUUID()}`;
    const rt = await getRuntime();
    assertNotAborted(signal);
    const startIndex = await startIndexForControl(sessionId, rt);
    assertNotAborted(signal);
    const run = track(
      (async () => {
        await exec(rt, deliveryId);
        return { sessionEnded };
      })(),
      waitUntil,
    );
    return createControlDelivery({ deliveryId, openStream, run, sessionId, startIndex });
  };

  return {
    agent: readerOf,
    cancel: (opts) =>
      runControl(opts?.signal, opts?.waitUntil, false, async (rt, deliveryId) => {
        let matched = false;
        await rt.cancel(sessionId, {
          deliveryId,
          onMatch: () => {
            matched = true;
          },
          ...(opts?.turnId !== undefined && { turnId: opts.turnId }),
        });
        if (matched) await afterCancel?.(rt, sessionId);
      }),
    clear: (opts) =>
      runControl(opts?.signal, opts?.waitUntil, false, (rt) => rt.clear(sessionId).then(() => {})),
    compact: (opts) =>
      runControl(opts?.signal, opts?.waitUntil, false, (rt) =>
        rt.compact(sessionId).then(() => {}),
      ),
    end: (opts) =>
      runControl(opts?.signal, opts?.waitUntil, true, async (rt, deliveryId) => {
        try {
          await beforeEnd?.(rt, sessionId);
          await rt.end(sessionId, undefined, deliveryId);
        } finally {
          afterEnd?.(sessionId);
        }
      }),
    id: sessionId,
    async respond(answers, respondOptions) {
      if (answers.length === 0) {
        throw new Error("session.respond() requires at least one answer.");
      }
      if (respondOptions?.signal?.aborted === true) {
        throw respondOptions.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      const deliveryId = respondOptions?.deliveryId ?? `d_${crypto.randomUUID()}`;
      const rt = await getRuntime();
      const pending = await rt.pending(sessionId);
      const targets = new Set<string>();
      const primary = pending.find(
        (entry) => entry.row.interactionId === answers[0]!.interactionId,
      );
      const targetSessionId = primary?.sessionId ?? sessionId;
      const targetRuntime = primary?.runtime ?? rt;
      const mappedAnswers = answers.map((answer) => {
        const match = pending.find((entry) => entry.row.interactionId === answer.interactionId);
        targets.add(match?.sessionId ?? sessionId);
        return {
          deliveryId,
          interactionId: match?.targetInteractionId ?? answer.interactionId,
          ...(answer.optionId !== undefined && { optionId: answer.optionId }),
          responder: respondOptions?.auth ?? null,
          responseId: `r_${crypto.randomUUID()}`,
          ...(answer.text !== undefined && { text: answer.text }),
        };
      });
      if (targets.size > 1) {
        throw new Error(
          `session.respond() cannot mix answers targeting different sessions (${[...targets].join(", ")}). Call session.respond() separately per target session.`,
        );
      }
      let acceptedInfo: ActorAccepted | undefined;
      let resolveAccepted!: () => void;
      const accepted = new Promise<void>((resolve) => {
        resolveAccepted = resolve;
      });
      const drivePromise = track(
        targetRuntime
          .deliver(
            targetSessionId,
            {
              answers: mappedAnswers,
              auth: respondOptions?.auth ?? null,
              deliveries: [{ deliveryId, parts: [] }],
              ...(respondOptions?.outputSchema !== undefined && {
                outputSchema: respondOptions.outputSchema,
              }),
            },
            {
              onAccepted(info) {
                acceptedInfo = info;
                resolveAccepted();
              },
            },
          )
          .then(async (res) => {
            if (res.duplicate === true && res.status === "running") {
              await targetRuntime.wake(targetSessionId);
            }
            return res;
          }),
        respondOptions?.waitUntil,
      );
      await awaitAcceptance(accepted, drivePromise, respondOptions?.signal);
      const startIndex =
        acceptedStartIndex(respondOptions?.deliveryId, acceptedInfo) ??
        (await fallbackStartIndex(targetSessionId, rt));
      return createTrackedDelivery({
        deliveryId,
        drivePromise,
        openStream: (opts) => openStreamFor(targetSessionId, opts),
        sessionId: targetSessionId,
        startIndex,
      });
    },
    async send(message, sendOptions) {
      if (sendOptions?.signal?.aborted === true) {
        throw sendOptions.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      const deliveryId = sendOptions?.deliveryId ?? `d_${crypto.randomUUID()}`;
      const rt = await getRuntime();
      let acceptedInfo: ActorAccepted | undefined;
      let resolveAccepted!: () => void;
      const accepted = new Promise<void>((resolve) => {
        resolveAccepted = resolve;
      });
      const drivePromise = track(
        rt
          .deliver(
            sessionId,
            {
              ...(sendOptions?.auth !== undefined && { auth: sendOptions.auth }),
              deliveries: [{ deliveryId, parts: userPartsOf(message) }],
              message,
              ...(sendOptions?.clientContext !== undefined && {
                clientContext: sendOptions.clientContext,
              }),
              ...pickTurnDeliveryFields(sendOptions),
              ...(sendOptions?.principalPolicy !== undefined && {
                principalPolicy: sendOptions.principalPolicy,
              }),
            },
            {
              onAccepted(info) {
                acceptedInfo = info;
                resolveAccepted();
              },
            },
          )
          .then(async (res) => {
            if (res.duplicate === true && res.status === "running") {
              await rt.wake(sessionId);
            }
            return res;
          }),
        sendOptions?.waitUntil,
      );
      await awaitAcceptance(accepted, drivePromise, sendOptions?.signal);
      const startIndex =
        acceptedStartIndex(sendOptions?.deliveryId, acceptedInfo) ??
        (await fallbackStartIndex(sessionId, rt));
      return createTrackedDelivery({
        deliveryId,
        drivePromise,
        openStream,
        sessionId,
        startIndex,
      });
    },
    snapshot: (snapshotOptions) => buildSnapshot(sessionId, openStream, snapshotOptions?.signal),
    stream: openStream,
    async wake(wakeOptions) {
      const rt = await getRuntime();
      const work = track(
        rt.wake(sessionId, { abortSignal: wakeOptions?.signal }),
        wakeOptions?.waitUntil,
      );
      if (wakeOptions?.waitUntil === undefined) await work;
    },
  };
}

export async function runRuntimeControl<TRuntime extends StrategyActorRuntime>(deps: {
  readonly afterCancel?: (rt: TRuntime, sessionId: string) => Promise<unknown>;
  readonly control: {
    readonly deliveryId?: string;
    readonly kind: "cancel" | "clear" | "compact";
    readonly turnId?: string | null;
    readonly waitUntil?: (promise: Promise<unknown>) => void;
  };
  readonly openStream: (
    sessionId: string,
    options?: SessionStreamOptions,
  ) => AsyncIterable<SessionStreamEvent>;
  readonly runtimeFor: (sessionId: string) => Promise<TRuntime>;
  readonly sessionId: string;
  readonly startIndexForControl: (sessionId: string, rt: TRuntime) => Promise<number>;
  readonly track: <T>(promise: Promise<T>, waitUntil?: (p: Promise<unknown>) => void) => Promise<T>;
}): Promise<Delivery> {
  const { afterCancel, control, openStream, runtimeFor, sessionId, startIndexForControl, track } =
    deps;
  const deliveryId = control.deliveryId ?? `d_${crypto.randomUUID()}`;
  const rt = await runtimeFor(sessionId);
  const startIndex = await startIndexForControl(sessionId, rt);
  const run = track(
    (async () => {
      if (control.kind === "cancel") {
        let matched = false;
        await rt.cancel(sessionId, {
          deliveryId,
          onMatch: () => {
            matched = true;
          },
          ...(control.turnId !== undefined && { turnId: control.turnId }),
        });
        if (matched) await afterCancel?.(rt, sessionId);
      } else if (control.kind === "clear") {
        await rt.clear(sessionId, control.deliveryId);
      } else {
        await rt.compact(
          sessionId,
          control.deliveryId !== undefined ? { deliveryId: control.deliveryId } : undefined,
        );
      }
      return { sessionEnded: false };
    })(),
    control.waitUntil,
  );
  return createControlDelivery({
    deliveryId,
    openStream: (streamOptions) => openStream(sessionId, streamOptions),
    run,
    sessionId,
    startIndex,
  });
}

export async function deliverRuntimeAuthorizationCallback<
  TRuntime extends FencedActorRuntime,
>(deps: {
  readonly callback: AuthorizationCallbackInput;
  readonly deliverOptions?: { readonly waitUntil?: (promise: Promise<unknown>) => void };
  readonly runtimeFor: (sessionId: string) => Promise<TRuntime>;
  readonly sessionId: string;
  readonly track: <T>(promise: Promise<T>, waitUntil?: (p: Promise<unknown>) => void) => Promise<T>;
}): Promise<void> {
  const { callback, deliverOptions, runtimeFor, sessionId, track } = deps;
  const digest = await sha256HexAsync(
    `${sessionId}:${callback.connectionName}:${callback.attemptId}`,
  );
  const deliveryId = `authcb_${digest.slice(0, 32)}`;
  const rt = await runtimeFor(sessionId);
  let resolveAccepted!: () => void;
  const accepted = new Promise<void>((resolve) => {
    resolveAccepted = resolve;
  });
  const drivePromise = track(
    rt.deliver(
      sessionId,
      {
        authorizationCallbacks: [callback],
        deliveries: [{ deliveryId, parts: [] }],
      },
      { onAccepted: resolveAccepted },
    ),
    deliverOptions?.waitUntil,
  );
  await Promise.race([accepted, drivePromise]);
}

async function matchesChallengeToken(hookUrl: string, token: string): Promise<boolean> {
  if (!URL.canParse(hookUrl)) return false;
  const parsed = parseEveConnectionCallbackRoutePath(new URL(hookUrl).pathname);
  if (parsed === undefined) return false;
  return await constantTimeEqual(parsed.token, token);
}

export async function hasRuntimePendingSignIn<TRuntime extends FencedActorRuntime>(deps: {
  readonly actorName?: string;
  readonly attemptId: string;
  readonly connectionName: string;
  readonly readRecord?: (
    sessionId: string,
    options?: ReadRecordOptions,
  ) => Promise<{ readonly actorName?: string; readonly state?: unknown } | undefined>;
  readonly runtimeFor: (sessionId: string) => Promise<TRuntime>;
  readonly sessionId: string;
  readonly token?: string;
}): Promise<boolean> {
  const { actorName, attemptId, connectionName, readRecord, runtimeFor, sessionId, token } = deps;
  const record =
    readRecord !== undefined
      ? await readRecord(sessionId, { fresh: true })
      : await (await runtimeFor(sessionId)).getRecord(sessionId);
  if (
    record?.state === undefined ||
    (actorName !== undefined && record.actorName !== undefined && record.actorName !== actorName)
  ) {
    return false;
  }
  const { signIns } = readHitlState(record.state as Parameters<typeof readHitlState>[0]);
  for (const challenge of signIns) {
    if (
      challenge.name === connectionName &&
      challenge.attemptId !== undefined &&
      (await constantTimeEqual(challenge.attemptId, attemptId)) &&
      (token === undefined || (await matchesChallengeToken(challenge.hookUrl, token)))
    ) {
      return true;
    }
  }
  return false;
}
