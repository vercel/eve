import { attachCommandDelivery } from "#channel/delivery.js";
import type { Runtime, SessionCommand, SessionCommandResult } from "#channel/types.js";
import { coreHost } from "#context/core-host.js";
import { registerInProcessRuntime } from "#execution/hosts.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { ensureEveCoreHostRegistered } from "#runtime/register-eve-host.js";
import { readInputText } from "#shared/input-text.js";
import { createRuntimeWithInit } from "./create-runtime.js";
import {
  createRuntimeStepLifecycle,
  toServerCoreAgentInput,
} from "#hosts/runtime/inline-agent-layers-loader.js";
import { getRuntimeBackend, registerRuntimeBackend, type RuntimeBackend } from "./internal.js";
import { handleRuntimeOAuthCallback } from "./oauth-callback.js";
import type { EveRuntime, RuntimeOptions } from "./types.js";

function toReadable<T>(iterable: AsyncIterable<T>): ReadableStream<T> {
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<T>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

function createRuntimeBridge(runtime: EveRuntime, backend: RuntimeBackend): Runtime {
  const dispatch = async <TCommand extends SessionCommand>(
    sessionId: string,
    command: TCommand,
  ): Promise<SessionCommandResult<TCommand>> => {
    const handle = runtime.session(sessionId);
    if (command.kind === "prewarm") {
      await backend.prewarm(sessionId);
      return { status: "ready" } as SessionCommandResult<TCommand>;
    }
    if (command.kind === "reset") {
      const delivery = await handle.end();
      await delivery.result();
      return attachCommandDelivery(
        { previousSessionId: sessionId, status: "reset" } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    if (command.kind === "cancel") {
      const delivery = await handle.cancel();
      await delivery.result();
      return attachCommandDelivery(
        { sessionId, status: "accepted" } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    if (command.kind === "clear") {
      const delivery = await handle.clear();
      await delivery.result();
      return attachCommandDelivery(
        { sessionId, status: "accepted" } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    if (command.kind === "compact") {
      const delivery = await handle.compact();
      await delivery.result();
      return attachCommandDelivery(
        { sessionId, status: "accepted" } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    if (command.kind === "send") {
      const deliveryId = command.idempotencyKey ?? command.delivery?.deliveryId;
      const inputText = readInputText(command.payload);
      const delivery =
        command.payload.answers !== undefined && command.payload.answers.length > 0
          ? await handle.respond(command.payload.answers, {
              ...(command.auth !== undefined && { auth: command.auth }),
              deliveryId,
              outputSchema: command.payload.outputSchema,
            })
          : backend.deliverStepInput !== undefined
            ? await backend.deliverStepInput(sessionId, {
                ...(command.auth !== undefined && { auth: command.auth }),
                ...(command.payload.context !== undefined &&
                  command.payload.context.length > 0 && { context: command.payload.context }),
                deliveryId,
                ...(command.payload.history !== undefined &&
                  command.payload.history.length > 0 && { history: command.payload.history }),
                ...(inputText !== undefined && { inputText }),
                ...(command.payload.message !== undefined && { message: command.payload.message }),
                ...(command.payload.outputSchema !== undefined && {
                  outputSchema: command.payload.outputSchema,
                }),
                ...(command.principalPolicy !== undefined && {
                  principalPolicy: command.principalPolicy,
                }),
                ...(command.turnPolicy !== undefined && { turnPolicy: command.turnPolicy }),
              })
            : await handle.send(command.payload.message ?? "", {
                ...(command.auth !== undefined && { auth: command.auth }),
                deliveryId,
                outputSchema: command.payload.outputSchema,
                ...(command.principalPolicy !== undefined && {
                  principalPolicy: command.principalPolicy,
                }),
                turnPolicy: command.turnPolicy,
              });
      return attachCommandDelivery(
        {
          deliveryId: delivery.deliveryId,
          sessionId: delivery.sessionId,
          status: "accepted",
        } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    throw new Error(`Embedded runtime bridge does not support session command "${command.kind}".`);
  };

  return {
    async createSession(input) {
      const sessionId = input.continuationToken ?? `session_${crypto.randomUUID()}`;
      const handle = runtime.session(sessionId);
      const deliveryId = input.idempotencyKey ?? input.delivery?.deliveryId;
      const inputText = readInputText(input.input);
      const delivery =
        backend.deliverStepInput !== undefined
          ? await backend.deliverStepInput(sessionId, {
              ...(input.auth !== undefined && { auth: input.auth }),
              ...(input.input.context !== undefined &&
                input.input.context.length > 0 && { context: input.input.context }),
              deliveryId,
              ...(input.input.history !== undefined &&
                input.input.history.length > 0 && { history: input.input.history }),
              ...(inputText !== undefined && { inputText }),
              ...(input.input.message !== undefined && { message: input.input.message }),
              ...(input.input.outputSchema !== undefined && {
                outputSchema: input.input.outputSchema,
              }),
            })
          : await handle.send(input.input.message ?? "", {
              ...(input.auth !== undefined && { auth: input.auth }),
              deliveryId,
              outputSchema: input.input.outputSchema,
            });
      return {
        continuationToken: sessionId,
        deliveryId: delivery.deliveryId,
        events: toReadable(delivery.stream()),
        runId: sessionId,
        sessionId,
      };
    },
    dispatchContinuation: ({ continuationToken, command }) => dispatch(continuationToken, command),
    dispatchSession: ({ sessionId, command }) => dispatch(sessionId, command),
    async getEventStream(sessionId, options): Promise<ReadableStream<SessionStreamEvent>> {
      return toReadable(runtime.session(sessionId).stream(options));
    },
    async getLineStream(sessionId, options): Promise<ReadableStream<unknown>> {
      return toReadable(
        (async function* () {
          for await (const { line } of backend.streamLines(sessionId, options)) {
            yield line;
          }
        })(),
      );
    },
    async getStreamTailIndex(sessionId) {
      const snap = await runtime.session(sessionId).snapshot();
      return snap.session.streamIndex - 1;
    },
    async prewarmSession(sessionId) {
      await backend.prewarm(sessionId);
      return { status: "ready" };
    },
    async resolveContinuation(continuationToken) {
      return { sessionId: continuationToken };
    },
  };
}

/**
 * Creates an embedded eve runtime backed by the chosen persistence strategy (`memory()`,
 * `indexedDb()`, `sqlite()`, `postgres()`, `supabase()`, `upstash()`, or `vercel()`).
 *
 * Automatically registers eve's server core host (OTel tracing, semantic error rules,
 * `web_search` provider resolution, and approval responder auth) and binds the active
 * in-process session runtime for `eve/server` helpers.
 */
export function createRuntime(options: RuntimeOptions): EveRuntime {
  ensureEveCoreHostRegistered();
  let backend!: RuntimeBackend;
  const lifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl: options.callbackBaseUrl,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      await backend.deliverAuthorizationCallback?.(sessionId, callback);
    },
  });
  const base = createRuntimeWithInit(options, {
    hostPorts: {
      ...coreHost(),
      stepLifecycle: lifecycle.port,
    },
    toCoreAgent: toServerCoreAgentInput,
  });
  const innerBackend = getRuntimeBackend(base);
  backend = {
    ...innerBackend,
    handleAuthorizationCallback: (request, params, ctx) =>
      handleRuntimeOAuthCallback(request, params, innerBackend, ctx),
    setCallbackBaseUrl: (baseUrl, sessionId) => lifecycle.setCallbackBaseUrl(baseUrl, sessionId),
  };
  const unregister = registerInProcessRuntime(createRuntimeBridge(base, backend));
  const runtime: EveRuntime = {
    async close() {
      unregister();
      try {
        await base.close();
      } finally {
        await lifecycle.close();
      }
    },
    run: (input, runOptions) => base.run(input, runOptions),
    session: (sessionId) => base.session(sessionId),
    wakeDueSessions: () => base.wakeDueSessions(),
  };
  registerRuntimeBackend(runtime, backend);
  return runtime;
}
