import type { AuthorizationChallenge } from "#harness/authorization.js";
import { signInInteractionId } from "#harness/interaction-facts.js";
import type { SessionStateMap } from "#harness/types.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { isObject } from "#shared/guards.js";
import { parseRelay, type Relay } from "./relays.js";
import type { PendingResponder } from "./responders.js";
import { resolveActiveAuthorizationChallenges } from "./sign-ins.js";

const REQUESTS_KEY = "eve.runtime.hitl.requests";

export interface HitlState {
  readonly signIns: readonly AuthorizationChallenge[];
  readonly responders: Readonly<Record<string, PendingResponder>>;
  readonly relays: ReadonlyMap<string, Relay>;
}

export interface HitlStateChange {
  readonly signIns?: readonly AuthorizationChallenge[];
  readonly relays?: Readonly<Record<string, Relay>>;
  readonly responders?: Readonly<Record<string, PendingResponder>>;
}

type Stored = Partial<Record<keyof HitlStateChange, unknown>>;

function record<T>(value: unknown): Readonly<Record<string, T>> {
  return isObject(value) && !Array.isArray(value) ? (value as Record<string, T>) : {};
}

function storedRequests(state: SessionStateMap | undefined): Stored {
  const requests = state?.[REQUESTS_KEY];
  return isObject(requests) ? requests : {};
}

export function readHitlState(state: SessionStateMap | undefined): HitlState {
  const raw = storedRequests(state);
  let relays: ReadonlyMap<string, Relay> | undefined;
  return {
    signIns: Array.isArray(raw.signIns) ? raw.signIns : [],
    responders: record<PendingResponder>(raw.responders),
    get relays() {
      return (relays ??= new Map(
        Object.entries(record(raw.relays)).flatMap(([id, value]) => {
          const relay = parseRelay(value);
          return relay === undefined ? [] : [[id, relay] as const];
        }),
      ));
    },
  };
}

export function holdsHitlRequests(state: SessionStateMap | undefined): boolean {
  const requests = state?.[REQUESTS_KEY];
  if (requests === undefined) return false;
  if (!isObject(requests) || Array.isArray(requests)) return true;
  const { signIns, relays } = requests as Stored;
  return (
    signIns !== undefined ||
    (relays !== undefined && (!isObject(relays) || Object.keys(relays).length > 0))
  );
}

export function writeHitlState<T extends { readonly state?: SessionStateMap }>(
  session: T,
  change: HitlStateChange,
  view?: SessionView,
): T {
  const stored = session.state?.[REQUESTS_KEY];
  const touching =
    change.signIns !== undefined || change.relays !== undefined || change.responders !== undefined;
  if (!touching && stored !== undefined && (!isObject(stored) || Array.isArray(stored))) {
    return session;
  }
  const raw = storedRequests(session.state);
  const current = readHitlState(session.state);
  const next: Record<string, unknown> = { ...raw };
  const put = (
    kind: keyof Stored,
    value: readonly unknown[] | Readonly<Record<string, unknown>>,
  ) => {
    if (Object.keys(value).length > 0) next[kind] = value;
    else delete next[kind];
  };
  const kept = <V>(values: Readonly<Record<string, V>>, keep: (id: string) => boolean) =>
    Object.fromEntries(Object.entries(values).filter(([id]) => keep(id)));
  const live = (present: boolean) => view !== undefined && present;
  if (change.signIns !== undefined || live(current.signIns.length > 0)) {
    put(
      "signIns",
      resolveActiveAuthorizationChallenges(change.signIns ?? current.signIns).filter(
        (challenge) => view?.interactions[signInInteractionId(challenge)]?.status !== "settled",
      ),
    );
  }
  if (change.relays !== undefined || live(current.relays.size > 0)) {
    const relays = { ...record<Relay>(raw.relays), ...change.relays };
    put(
      "relays",
      kept(
        relays,
        (id) =>
          view === undefined ||
          parseRelay(relays[id]) === undefined ||
          view.interactions[id]?.status === "open",
      ),
    );
  }
  if (change.responders !== undefined || view !== undefined) {
    put(
      "responders",
      kept(
        { ...current.responders, ...change.responders },
        (id) => view === undefined || (view.responses[id]?.status ?? "settled") !== "settled",
      ),
    );
  }
  const state: Record<string, unknown> = { ...session.state };
  delete state[REQUESTS_KEY];
  if (Object.keys(next).length > 0) state[REQUESTS_KEY] = next;
  return { ...session, state: Object.keys(state).length > 0 ? state : undefined };
}
