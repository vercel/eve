import type { SessionAuthContext } from "#shared/session-types.js";
import {
  attachParentContext,
  contextStorage,
  type AlsContext,
  type ContextContainer,
} from "#context/container.js";
import type { ContextKey, ContextReader } from "#context/key.js";
import {
  CONNECTION_AUTHORIZATION_IN_FLIGHT_TOKENS_KEY_NAME,
  CONNECTION_AUTHORIZATION_RESOLVERS_KEY_NAME,
  CONNECTION_AUTHORIZATION_TOKENS_KEY_NAME,
} from "#context/key-names.js";
import {
  AuthKey,
  InitiatorAuthKey,
  ParentSessionKey,
  type Session,
  SessionKey,
  SessionPredecessorKey,
  SteeredByKey,
  TurnDeliveryIdsKey,
} from "#context/keys.js";
import type { DetachedTaskAuthSnapshot } from "#kernel/continuation.js";

export interface TurnAuthority {
  readonly current: SessionAuthContext | null;
  readonly deliveryIds: readonly string[];
  readonly initiator: SessionAuthContext | null;
  readonly steeredBy: readonly SessionAuthContext[];
}

export interface SessionAuthSummary {
  readonly current: SessionAuthContext | null;
  readonly initiator: SessionAuthContext | null;
  readonly steeredBy?: readonly SessionAuthContext[];
}

export function readTurnAuthority(ctx: Pick<ContextReader, "get">): TurnAuthority {
  return {
    current: ctx.get(AuthKey) ?? null,
    deliveryIds: ctx.get(TurnDeliveryIdsKey) ?? [],
    initiator: ctx.get(InitiatorAuthKey) ?? null,
    steeredBy: ctx.get(SteeredByKey) ?? [],
  };
}

export function isTurnSteered(ctx: Pick<ContextReader, "get"> | undefined): boolean {
  return (ctx?.get(SteeredByKey) ?? []).length > 0;
}

export function sessionAuthSummary(
  ctx: Pick<ContextReader, "get">,
  options: { readonly fallbackInitiatorToCurrent?: boolean } = {},
): SessionAuthSummary {
  const authority = readTurnAuthority(ctx);
  const rawInitiator = ctx.get(InitiatorAuthKey);
  const initiator =
    options.fallbackInitiatorToCurrent === true && rawInitiator === undefined
      ? authority.current
      : (rawInitiator ?? null);
  return {
    current: authority.current,
    initiator,
    ...(authority.steeredBy.length > 0 && { steeredBy: authority.steeredBy }),
  };
}

export function buildSessionValue(
  ctx: Pick<ContextReader, "get">,
  input: {
    readonly metadata?: Session["turn"]["metadata"];
    readonly sequence: number;
    readonly sessionId: string;
    readonly turnId: string;
  },
): Session {
  const parent = ctx.get(ParentSessionKey);
  const predecessor = ctx.get(SessionPredecessorKey);
  return Object.freeze({
    auth: sessionAuthSummary(ctx, { fallbackInitiatorToCurrent: true }),
    ...(parent !== undefined && { parent }),
    ...(predecessor !== undefined && { predecessor }),
    sessionId: input.sessionId,
    turn: {
      id: input.turnId,
      sequence: input.sequence,
      ...(input.metadata !== undefined && { metadata: input.metadata }),
    },
  });
}

export function clearTurnSteeredBy(ctx: Pick<ContextContainer, "delete">): void {
  ctx.delete(SteeredByKey);
}

const ISOLATED_CREDENTIAL_CACHE_KEYS = [
  CONNECTION_AUTHORIZATION_RESOLVERS_KEY_NAME,
  CONNECTION_AUTHORIZATION_TOKENS_KEY_NAME,
  CONNECTION_AUTHORIZATION_IN_FLIGHT_TOKENS_KEY_NAME,
] as const;

const SCOPED_AUTH_KEYS = new Set<string>([
  AuthKey.name,
  InitiatorAuthKey.name,
  SteeredByKey.name,
  SessionKey.name,
  ...ISOLATED_CREDENTIAL_CACHE_KEYS,
]);

function createScopedAuthContext(
  parent: AlsContext,
  snapshot: DetachedTaskAuthSnapshot | undefined,
): AlsContext {
  const overrides = new Map<string, unknown>();
  const overrideKeys = new Map<string, ContextKey<unknown>>();
  const deleted = new Set<string>(ISOLATED_CREDENTIAL_CACHE_KEYS);
  const nextCurrent = (snapshot?.current ?? null) as SessionAuthContext | null;
  const nextInitiator = (snapshot?.initiator ?? nextCurrent) as SessionAuthContext | null;
  const nextSteeredBy = snapshot?.steeredBy as readonly SessionAuthContext[] | undefined;
  overrides.set(AuthKey.name, nextCurrent);
  overrideKeys.set(AuthKey.name, AuthKey);
  overrides.set(InitiatorAuthKey.name, nextInitiator);
  overrideKeys.set(InitiatorAuthKey.name, InitiatorAuthKey);
  if (nextSteeredBy?.length) {
    overrides.set(SteeredByKey.name, [...nextSteeredBy]);
    overrideKeys.set(SteeredByKey.name, SteeredByKey);
  } else {
    deleted.add(SteeredByKey.name);
  }
  const prevSession = parent.get(SessionKey);
  if (prevSession !== undefined) {
    overrides.set(SessionKey.name, {
      ...prevSession,
      auth: {
        current: nextCurrent,
        initiator: nextInitiator,
        ...(nextSteeredBy?.length && { steeredBy: [...nextSteeredBy] }),
      },
    });
    overrideKeys.set(SessionKey.name, SessionKey);
  }
  const scoped: AlsContext = {
    get localDevRequest() {
      return parent.localDevRequest;
    },
    get<T>(key: ContextKey<T>): T | undefined {
      if (overrides.has(key.name)) return overrides.get(key.name) as T;
      if (deleted.has(key.name)) return undefined;
      return parent.get(key);
    },
    has<T>(key: ContextKey<T>): boolean {
      if (overrides.has(key.name)) return true;
      if (deleted.has(key.name)) return false;
      return parent.has(key);
    },
    require<T>(key: ContextKey<T>): T {
      if (!scoped.has(key)) throw new Error(`Context key "${key.name}" is not set.`);
      return scoped.get(key) as T;
    },
    set<T>(key: ContextKey<T>, valueOrUpdater: T | ((current: T | undefined) => T)): T {
      if (SCOPED_AUTH_KEYS.has(key.name)) {
        const value =
          typeof valueOrUpdater === "function"
            ? (valueOrUpdater as (current: T | undefined) => T)(scoped.get(key))
            : valueOrUpdater;
        deleted.delete(key.name);
        overrides.set(key.name, value);
        overrideKeys.set(key.name, key as ContextKey<unknown>);
        return value;
      }
      return parent.set(key, valueOrUpdater);
    },
    ensure<T>(key: ContextKey<T>, create: () => T): T {
      if (scoped.has(key)) return scoped.require(key);
      return scoped.set(key, create());
    },
    delete<T>(key: ContextKey<T>): boolean {
      if (SCOPED_AUTH_KEYS.has(key.name)) {
        const existed = scoped.has(key);
        overrides.delete(key.name);
        overrideKeys.delete(key.name);
        deleted.add(key.name);
        return existed;
      }
      return parent.delete(key);
    },
    setVirtualContext<T>(key: ContextKey<T>, value: T): void {
      if (SCOPED_AUTH_KEYS.has(key.name)) {
        deleted.delete(key.name);
        overrides.set(key.name, value);
        overrideKeys.set(key.name, key as ContextKey<unknown>);
        return;
      }
      parent.setVirtualContext(key, value);
    },
    *entries() {
      const yielded = new Set<string>();
      for (const [key, value] of parent.entries()) {
        if (deleted.has(key.name)) continue;
        yielded.add(key.name);
        yield [key, overrides.has(key.name) ? overrides.get(key.name) : value] as const;
      }
      for (const [name, value] of overrides) {
        if (yielded.has(name)) continue;
        const key = overrideKeys.get(name);
        if (key !== undefined) yield [key, value] as const;
      }
    },
  };
  return attachParentContext(scoped, parent);
}

export async function runWithDetachedAuthSnapshot<T>(
  als: AlsContext | undefined,
  snapshot: DetachedTaskAuthSnapshot | undefined,
  fn: (scopedCtx: AlsContext | undefined) => Promise<T>,
): Promise<T> {
  if (als === undefined) return await fn(undefined);
  const scoped = createScopedAuthContext(als, snapshot);
  return await contextStorage.run(scoped, () => fn(scoped));
}
