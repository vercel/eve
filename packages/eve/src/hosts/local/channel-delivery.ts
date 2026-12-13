import { buildAdapterContext } from "#channel/adapter-context.js";
import { seedChannelState, type ChannelAdapter } from "#channel/adapter.js";
import type { DeliverPayload, SessionAuthContext } from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, ContinuationTokenKey, SessionIdKey } from "#context/keys.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { deepEqual } from "#shared/deep-equal.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import { snapshotValue } from "#shared/value-delta.js";

export interface LocalChannelDeliverOptions {
  readonly auth?: SessionAuthContext | null;
  readonly continuationToken?: string;
  readonly sessionId: string;
}

export interface PreparedChannelDelivery {
  readonly input: DeliverPayload;
  readonly statePatch?: Record<string, unknown>;
}

const asStateRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

const hasDeliverableInput = (payload: DeliverPayload): boolean =>
  payload.message !== undefined ||
  (payload.answers?.length ?? 0) > 0 ||
  (payload.context?.length ?? 0) > 0 ||
  (readClientContext(payload)?.length ?? 0) > 0 ||
  payload.outputSchema !== undefined;

const diffStatePatch = (
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  base?: Record<string, unknown>,
): Record<string, unknown> | undefined => {
  const out: Record<string, unknown> = { __proto__: null, ...base };
  if (after !== undefined) {
    for (const [key, value] of Object.entries(after)) {
      if (before === undefined || !deepEqual(before[key], value)) out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

function mergeDeliveryHistory(
  base: DeliverPayload["history"],
  next: DeliverPayload["history"],
): NonNullable<DeliverPayload["history"]> {
  if (next === undefined || next.length === 0) return base ?? [];
  if (base === undefined || base.length === 0) return next;
  const alreadyIncluded =
    next.length >= base.length &&
    base.every((message, index) => JSON.stringify(message) === JSON.stringify(next[index]));
  return alreadyIncluded ? next : [...base, ...next];
}

export async function prepareChannelDelivery(
  adapter: ChannelAdapter,
  payload: DeliverPayload,
  options: LocalChannelDeliverOptions,
): Promise<PreparedChannelDelivery | undefined> {
  const adapterState = asStateRecord(adapter.state);
  const state = seedChannelState(adapter.state, asStateRecord(payload.state));
  const seededPatch = diffStatePatch(adapterState, state);
  if (adapter.deliver === undefined || !hasDeliverableInput(payload)) {
    return {
      input: payload,
      ...(seededPatch !== undefined && { statePatch: seededPatch }),
    };
  }
  const auth = options.auth;
  const container = new ContextContainer();
  container.set(SessionIdKey, options.sessionId);
  container.set(AuthKey, auth ?? null);
  if (options.continuationToken !== undefined) {
    container.set(ContinuationTokenKey, options.continuationToken);
  }
  const deliveredPayload: DeliverPayload =
    auth === undefined
      ? payload
      : attachClientContext(
          attachInputText({ ...payload, auth }, readInputText(payload)),
          readClientContext(payload),
        );
  const adapterCtx = buildAdapterContext({ ...adapter, state }, container);
  const before = snapshotValue(state);
  const delivered = await contextStorage.run(container, () =>
    adapter.deliver!(deliveredPayload, adapterCtx),
  );
  if (delivered === undefined || delivered === null) return undefined;
  const statePatch = diffStatePatch(before, adapterCtx.state, seededPatch);
  const history = mergeDeliveryHistory(payload.history, delivered.history);
  const input = attachClientContext(
    attachInputText(
      {
        ...delivered,
        ...(history.length > 0 && { history }),
      } as DeliverPayload,
      readInputText(delivered) ?? readInputText(payload),
    ),
    readClientContext(delivered) ?? readClientContext(payload),
  );
  return {
    input,
    ...(statePatch !== undefined && { statePatch }),
  };
}
