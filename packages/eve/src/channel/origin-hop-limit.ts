import type { Runtime } from "#channel/types.js";
import { createLogger } from "#context/logging.js";
import {
  DEFAULT_ORIGIN_MAX_HOPS,
  originHopLimitReached,
  readSessionOrigin,
  SessionOriginHopLimitError,
} from "#shared/session-origin.js";
import type { SessionAuthContext } from "#shared/session-types.js";

const log = createLogger("channel.runtime");

export function assertMaxOriginHops(maxOriginHops: number): void {
  if (!Number.isSafeInteger(maxOriginHops) || maxOriginHops < 1) {
    throw new RangeError(`maxOriginHops must be a positive integer, got ${maxOriginHops}.`);
  }
}

export function withOriginHopLimit<TRuntime extends Runtime>(
  runtime: TRuntime,
  maxOriginHops: number = DEFAULT_ORIGIN_MAX_HOPS,
): TRuntime {
  assertMaxOriginHops(maxOriginHops);
  const guard = (
    auth: SessionAuthContext | null | undefined,
    fields: Readonly<Record<string, unknown>>,
  ): void => {
    if (!originHopLimitReached(auth, maxOriginHops)) return;
    const origin = readSessionOrigin(auth ?? null);
    log.warn("origin hop limit reached; wake dropped", {
      ...fields,
      maxOriginHops,
      originHops: origin?.hops,
      originKind: origin?.kind,
      originPrincipal: origin?.principal,
      principalId: auth?.principalId,
    });
    throw new SessionOriginHopLimitError(maxOriginHops);
  };
  return {
    ...runtime,
    async createSession(input) {
      guard(input.auth, {
        channelName: input.channelName,
        continuationToken: input.continuationToken,
      });
      return await runtime.createSession(input);
    },
    async dispatchContinuation(input) {
      if (input.command.kind === "send") {
        guard(input.command.auth, { continuationToken: input.continuationToken });
      }
      guard(input.successor?.auth, {
        channelName: input.successor?.channelName,
        continuationToken: input.continuationToken,
      });
      return await runtime.dispatchContinuation(input);
    },
    async dispatchSession(input) {
      if (input.command.kind === "send") guard(input.command.auth, { sessionId: input.sessionId });
      return await runtime.dispatchSession(input);
    },
  };
}
