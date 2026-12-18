import { readHitlState } from "#harness/hitl/index.js";
import type { AuthorizationCallbackInput } from "#harness/types.js";
import type { FencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { Delivery } from "#shared/delivery.js";
import { attachInputText } from "#shared/input-text.js";
import type { ChildSessionReader, SessionStreamOptions } from "#shared/session.js";
import { sha256HexAsync } from "#shared/sha256.js";
import {
  buildSnapshot,
  createControlDelivery,
  createTrackedDelivery,
  userPartsOf,
} from "./delivery.js";
import { constantTimeEqual } from "./http-security.js";
import {
  getLoadedAgentInternals,
  type RuntimeSessionOpenOptions,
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

export function agentIdentity(agent: RuntimeAgentInput | undefined): {
  readonly agentId: string;
  readonly agentName?: string;
} {
  if (agent === undefined) return { agentId: "agent" };
  const loaded = getLoadedAgentInternals(agent);
  if (loaded !== undefined) return { agentId: loaded.id, agentName: loaded.name };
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
  build: (agent: RuntimeAgentInput, agentKey?: string) => Promise<TRuntime> | TRuntime,
) {
  const runtimes = new Map<string, Promise<TRuntime>>();
  const agentKeys = new Map<string, string>();

  return {
    clear() {
      runtimes.clear();
      agentKeys.clear();
    },
    forget(sessionId: string) {
      const scopeKey = keyForSession(sessionId);
      if (init.agent === undefined) {
        const prefix = `${scopeKey}\0`;
        for (const key of runtimes.keys()) {
          if (key.startsWith(prefix)) runtimes.delete(key);
        }
      }
      agentKeys.delete(scopeKey);
    },
    rememberAgentKey(sessionId: string, agentKey: string | undefined) {
      if (agentKey !== undefined) {
        const key = keyForSession(sessionId);
        if (!agentKeys.has(key)) {
          agentKeys.set(key, agentKey);
          if (agentKeys.size > MAX_CACHED_RUNTIMES) {
            const oldest = agentKeys.keys().next().value;
            if (oldest !== undefined) agentKeys.delete(oldest);
          }
        }
      }
    },
    runtimeFor(sessionId: string, agentKey?: string): Promise<TRuntime> {
      const scopeKey = keyForSession(sessionId);
      const resolvedAgentKey = agentKey ?? agentKeys.get(scopeKey);
      const cacheKey = `${init.agent !== undefined ? DEFAULT_AGENT_KEY : scopeKey}\0${resolvedAgentKey ?? ""}`;
      const cached = runtimes.get(cacheKey);
      if (cached !== undefined) {
        runtimes.delete(cacheKey);
        runtimes.set(cacheKey, cached);
        return cached;
      }
      const created = (async () => {
        const resolved =
          init.agent !== undefined
            ? init.agent
            : await init.resolveAgent!(
                scopeKey,
                resolvedAgentKey !== undefined ? { agentKey: resolvedAgentKey } : {},
              );
        return await build(resolved, resolvedAgentKey);
      })();
      created.catch(() => {
        if (runtimes.get(cacheKey) === created) runtimes.delete(cacheKey);
      });
      while (runtimes.size >= MAX_CACHED_RUNTIMES) {
        const oldest = runtimes.keys().next().value;
        if (oldest === undefined) break;
        runtimes.delete(oldest);
        if (init.agent === undefined) {
          const sep = oldest.indexOf("\0");
          agentKeys.delete(sep === -1 ? oldest : oldest.slice(0, sep));
        }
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
  let acceptedNextLineSeq: number | undefined;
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
          {
            answers: mappedAnswers,
            auth: input.auth ?? null,
            deliveries: [{ deliveryId, parts: [] }],
            ...(input.outputSchema !== undefined && { outputSchema: input.outputSchema }),
            ...(input.preserveAuthAttributes !== undefined && {
              preserveAuthAttributes: input.preserveAuthAttributes,
            }),
          },
          {
            ...(targetSessionId === sessionId &&
              input.channelMeta !== undefined && { channelMeta: input.channelMeta }),
            onAccepted(info) {
              acceptedNextLineSeq = info?.nextLineSeq;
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
    const startIndex = input.deliveryId !== undefined ? 0 : (acceptedNextLineSeq ?? 0);
    return createTrackedDelivery({
      deliveryId,
      drivePromise,
      openStream: (streamOptions) => streamEvents(targetSessionId, streamOptions),
      sessionId: targetSessionId,
      startIndex,
    });
  }
  const stepPayload = attachInputText(
    {
      ...(input.auth !== undefined && { auth: input.auth }),
      ...(input.context !== undefined && input.context.length > 0 && { context: input.context }),
      deliveries: [
        {
          deliveryId,
          parts: input.message !== undefined ? userPartsOf(input.message) : [],
        },
      ],
      ...(input.history !== undefined && input.history.length > 0 && { history: input.history }),
      ...(input.message !== undefined && { message: input.message }),
      ...(input.outputSchema !== undefined && { outputSchema: input.outputSchema }),
      ...(input.preserveAuthAttributes !== undefined && {
        preserveAuthAttributes: input.preserveAuthAttributes,
      }),
      ...(input.principalPolicy !== undefined && { principalPolicy: input.principalPolicy }),
      ...(input.turnPolicy !== undefined && { turnPolicy: input.turnPolicy }),
      ...(input.uploadPolicy !== undefined && { uploadPolicy: input.uploadPolicy }),
    },
    input.inputText,
  );
  const drivePromise = track(
    rt
      .deliver(sessionId, stepPayload, {
        ...(input.channelMeta !== undefined && { channelMeta: input.channelMeta }),
        onAccepted(info) {
          acceptedNextLineSeq = info?.nextLineSeq;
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
  const startIndex = input.deliveryId !== undefined ? 0 : (acceptedNextLineSeq ?? 0);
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
    agentKey?: string,
  ) => AsyncIterable<SessionStreamEvent>;
  readonly rememberAgentKey: (sessionId: string, agentKey: string | undefined) => void;
  readonly runtimeFor: (sessionId: string, agentKey?: string) => Promise<TRuntime>;
  readonly sessionId: string;
  readonly sessionOptions?: RuntimeSessionOpenOptions;
  readonly startIndexForControl: (sessionId: string, rt: TRuntime) => Promise<number>;
  readonly track: <T>(promise: Promise<T>, waitUntil?: (p: Promise<unknown>) => void) => Promise<T>;
}): RuntimeSessionHandle {
  const {
    afterCancel,
    afterEnd,
    beforeEnd,
    fallbackStartIndex,
    openStream: openStreamFor,
    rememberAgentKey,
    runtimeFor,
    sessionId,
    sessionOptions,
    startIndexForControl,
    track,
  } = deps;

  const explicitAgentKey = sessionOptions?.agentKey;
  const getRuntime = () => runtimeFor(sessionId, explicitAgentKey);
  const openStream = (opts?: SessionStreamOptions) =>
    openStreamFor(sessionId, opts, explicitAgentKey);
  const readerOf = createChildSessionReader((id, opts) =>
    openStreamFor(id, opts, explicitAgentKey),
  );

  const assertNotAborted = (signal: AbortSignal | undefined) => {
    if (signal?.aborted === true) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
  };

  const runControl = async (
    signal: AbortSignal | undefined,
    waitUntil: ((p: Promise<unknown>) => void) | undefined,
    sessionEnded: boolean,
    exec: (rt: TRuntime) => Promise<void>,
  ) => {
    assertNotAborted(signal);
    const deliveryId = `d_${crypto.randomUUID()}`;
    const rt = await getRuntime();
    assertNotAborted(signal);
    const startIndex = await startIndexForControl(sessionId, rt);
    assertNotAborted(signal);
    const run = track(
      (async () => {
        await exec(rt);
        return { sessionEnded };
      })(),
      waitUntil,
    );
    return createControlDelivery({ deliveryId, openStream, run, sessionId, startIndex });
  };

  return {
    agent: readerOf,
    cancel: (opts) =>
      runControl(opts?.signal, opts?.waitUntil, false, async (rt) => {
        let matched = false;
        await rt.cancel(sessionId, {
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
      runControl(opts?.signal, opts?.waitUntil, true, async (rt) => {
        try {
          await beforeEnd?.(rt, sessionId);
          await rt.end(sessionId);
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
      let acceptedNextLineSeq: number | undefined;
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
                acceptedNextLineSeq = info?.nextLineSeq;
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
      rememberAgentKey(sessionId, explicitAgentKey);
      const startIndex =
        respondOptions?.deliveryId !== undefined
          ? 0
          : (acceptedNextLineSeq ?? (await fallbackStartIndex(targetSessionId, rt)));
      return createTrackedDelivery({
        deliveryId,
        drivePromise,
        openStream: (opts) => openStreamFor(targetSessionId, opts, explicitAgentKey),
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
      let acceptedNextLineSeq: number | undefined;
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
              ...(sendOptions?.outputSchema !== undefined && {
                outputSchema: sendOptions.outputSchema,
              }),
              ...(sendOptions?.principalPolicy !== undefined && {
                principalPolicy: sendOptions.principalPolicy,
              }),
              ...(sendOptions?.turnPolicy !== undefined && {
                turnPolicy: sendOptions.turnPolicy,
              }),
            },
            {
              onAccepted(info) {
                acceptedNextLineSeq = info?.nextLineSeq;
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
      rememberAgentKey(sessionId, explicitAgentKey);
      const startIndex =
        sendOptions?.deliveryId !== undefined
          ? 0
          : (acceptedNextLineSeq ?? (await fallbackStartIndex(sessionId, rt)));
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

export async function hasRuntimePendingSignIn<TRuntime extends FencedActorRuntime>(deps: {
  readonly attemptId: string;
  readonly connectionName: string;
  readonly readRecord?: (sessionId: string) => Promise<{ readonly state?: unknown } | undefined>;
  readonly runtimeFor: (sessionId: string) => Promise<TRuntime>;
  readonly sessionId: string;
}): Promise<boolean> {
  const { attemptId, connectionName, readRecord, runtimeFor, sessionId } = deps;
  const record =
    readRecord !== undefined
      ? await readRecord(sessionId)
      : await (await runtimeFor(sessionId)).getRecord(sessionId);
  if (record?.state === undefined) return false;
  const { signIns } = readHitlState(record.state as Parameters<typeof readHitlState>[0]);
  for (const challenge of signIns) {
    if (
      challenge.name === connectionName &&
      challenge.attemptId !== undefined &&
      (await constantTimeEqual(challenge.attemptId, attemptId))
    ) {
      return true;
    }
  }
  return false;
}
