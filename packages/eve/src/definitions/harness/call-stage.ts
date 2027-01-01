import { tasksSnapshotOf } from "#definitions/harness/context.js";
import { hasStage, once, runOnion, type HarnessStack } from "#definitions/harness/stack-model.js";
import type { PublicAgentStaticModelDefinition } from "#shared/agent-definition.js";
import * as HD from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";

type CallRequestBase = Pick<HD.HarnessRequest, "instructions" | "messages"> & {
  readonly tools?: HD.HarnessRequest["tools"];
};
export type CallOverrideKey = keyof HD.HarnessCallOverrides;
export interface CallAttemptRequest extends HD.HarnessRequest {
  readonly model?: PublicAgentStaticModelDefinition;
}
export interface CallAttemptMeta<TTarget = unknown> {
  readonly explicit: ReadonlySet<CallOverrideKey>;
  readonly explicitProviderOptions?: Readonly<Record<string, JsonObject>>;
  readonly resolvedTarget?: TTarget;
}
export interface ResolvedCallTarget<TTarget = unknown> {
  readonly model: HD.HarnessModelSnapshot;
  readonly request: HD.HarnessRequest;
  readonly target: TTarget;
}
export interface CallRequestTransition {
  readonly next: CallRequestBase;
  readonly prev: CallRequestBase;
}

const rebaseItems = <T>(
  cur: readonly T[],
  prev: readonly T[],
  next: readonly T[],
  keepReplaced: boolean,
): readonly T[] =>
  cur === prev
    ? next
    : cur.length >= prev.length && prev.every((item, i) => cur[i] === item)
      ? cur.length === prev.length
        ? next
        : [...next, ...cur.slice(prev.length)]
      : keepReplaced
        ? cur
        : next;

export const rebaseCallRequest = (
  req: CallAttemptRequest,
  prev: CallRequestBase,
  next: CallRequestBase,
): CallAttemptRequest =>
  definedFields<CallAttemptRequest>({
    ...req,
    instructions: rebaseItems(req.instructions, prev.instructions, next.instructions, true),
    messages: rebaseItems(req.messages, prev.messages, next.messages, false),
    tools: next.tools !== undefined && req.tools === prev.tools ? next.tools : req.tools,
  });

export function mergeProviderOptionsShallow(
  base: Readonly<Record<string, JsonObject>> | undefined,
  override: Readonly<Record<string, JsonObject>> | undefined,
): Readonly<Record<string, JsonObject>> | undefined {
  if (!override) return base;
  const out: Record<string, JsonObject> = { ...base };
  for (const [ns, v] of Object.entries(override))
    if (v !== undefined) out[ns] = out[ns] ? { ...out[ns], ...v } : { ...v };
  return out;
}

const CALL_KEYS: readonly CallOverrideKey[] = [
  "instructions",
  "messages",
  "tools",
  "model",
  "reasoning",
  "maxOutputTokens",
  "providerOptions",
  "toolChoice",
  "timeout",
  "allowEmptyStop",
];

function mergeCallOverride(
  base: CallAttemptRequest,
  ov: HD.HarnessCallOverrides | undefined,
  explicit: ReadonlySet<CallOverrideKey>,
  explicitPO: Readonly<Record<string, JsonObject>> | undefined,
) {
  if (!ov) return definedFields({ explicit, explicitProviderOptions: explicitPO, request: base });
  const nextEx = new Set(explicit);
  const request: CallAttemptRequest = { ...base };
  for (const key of CALL_KEYS) {
    const val = ov[key];
    if (val === undefined) continue;
    nextEx.add(key);
    Object.assign(request, {
      [key]:
        key === "instructions"
          ? HD.normalizeInstructionsInput(val as HD.InstructionsInput, "call.instructions")
          : key === "providerOptions"
            ? mergeProviderOptionsShallow(
                base.providerOptions,
                val as Readonly<Record<string, JsonObject>>,
              )
            : val,
    });
  }
  return definedFields({
    explicit: nextEx,
    explicitProviderOptions:
      ov.providerOptions !== undefined
        ? mergeProviderOptionsShallow(explicitPO, ov.providerOptions)
        : explicitPO,
    request,
  });
}

const stripCallModel = (request: CallAttemptRequest): HD.HarnessRequest => {
  const { model, ...rest } = request;
  void model;
  return rest;
};
const desc = (value: unknown) => ({ enumerable: true, value });

export const runCallStage = <TResult, TTarget = unknown>(
  stack: HarnessStack,
  baseCtx: HD.HarnessCallContext,
  bottom: (request: CallAttemptRequest, meta: CallAttemptMeta<TTarget>) => Promise<TResult>,
  options?: {
    readonly bindCompact?: (
      refresh: (t: CallRequestTransition) => void,
    ) => (
      o?: { readonly overflow?: boolean },
      r?: CallAttemptRequest,
      t?: TTarget,
    ) => Promise<boolean>;
    readonly resolveModelSwitch?: (input: {
      readonly current: CallAttemptRequest;
      readonly explicit: ReadonlySet<CallOverrideKey>;
      readonly explicitProviderOptions?: Readonly<Record<string, JsonObject>>;
      readonly model: PublicAgentStaticModelDefinition;
    }) => Promise<ResolvedCallTarget<TTarget>>;
  },
): Promise<TResult> => {
  const emptyMeta: CallAttemptMeta<TTarget> = { explicit: new Set() };
  if (!hasStage(stack, "call")) return bottom(baseCtx.request, emptyMeta);
  const callLayers = stack.layers.flatMap(({ definition }) =>
    definition?.call ? [definition.call] : [],
  );
  if (!callLayers.length) return bottom(baseCtx.request, emptyMeta);
  let phase: "ready" | "running" | "succeeded" = "ready";
  const refreshes: CallRequestTransition[] = [];
  const rawCompact =
    baseCtx.purpose === "turn"
      ? (options?.bindCompact?.((t) => refreshes.push(t)) ?? baseCtx.compact)
      : undefined;
  const loadTasks = baseCtx.getTasks ?? once(() => tasksSnapshotOf());
  const noEstimate = async (): Promise<number | undefined> => undefined;
  const fresh = (epoch: number, req: CallAttemptRequest) => {
    let cur = req;
    for (let i = epoch; i < refreshes.length; i += 1)
      cur = rebaseCallRequest(cur, refreshes[i]!.prev, refreshes[i]!.next);
    return cur;
  };
  return runOnion(
    callLayers,
    {
      epoch: 0,
      explicit: new Set<CallOverrideKey>() as ReadonlySet<CallOverrideKey>,
      explicitProviderOptions: undefined as Readonly<Record<string, JsonObject>> | undefined,
      modelSnapshot: baseCtx.model,
      request: baseCtx.request as CallAttemptRequest,
      resolvedTarget: undefined as TTarget | undefined,
    },
    (call, state, below) => {
      const current = fresh(state.epoch, state.request);
      const entryEpoch = refreshes.length;
      const stale =
        state.explicit.has("model") ||
        state.explicit.has("messages") ||
        state.explicit.has("instructions") ||
        state.explicit.has("tools");
      const ctx = Object.create(baseCtx, {
        ...(rawCompact && {
          compact: desc((o?: { readonly overflow?: boolean }) =>
            rawCompact(o, fresh(entryEpoch, current), state.resolvedTarget),
          ),
        }),
        ...(stale && { getEstimatedInputTokens: desc(noEstimate) }),
        getTasks: desc(loadTasks),
        model: desc(state.modelSnapshot),
        request: desc(current.model === undefined ? current : stripCallModel(current)),
      }) as HD.HarnessCallContext;
      return call(ctx, async (ov) => {
        const {
          explicit,
          explicitProviderOptions,
          request: merged,
        } = mergeCallOverride(current, ov, state.explicit, state.explicitProviderOptions);
        const epoch = refreshes.length;
        const rebased = fresh(entryEpoch, merged);
        let { modelSnapshot, resolvedTarget } = state;
        let request = rebased;
        if (ov?.model !== undefined && options?.resolveModelSwitch) {
          const sw = await options.resolveModelSwitch(
            definedFields({ current: rebased, explicit, explicitProviderOptions, model: ov.model }),
          );
          modelSnapshot = sw.model;
          request = { ...sw.request, model: ov.model };
          resolvedTarget = sw.target;
        } else if (ov?.model !== undefined) {
          modelSnapshot =
            typeof ov.model === "string"
              ? ov.model === modelSnapshot.id
                ? modelSnapshot
                : { id: ov.model }
              : { id: "modelId" in ov.model ? String(ov.model.modelId) : modelSnapshot.id };
        }
        return below({
          epoch,
          explicit,
          explicitProviderOptions,
          modelSnapshot,
          request,
          resolvedTarget,
        });
      });
    },
    async ({ epoch, explicit, explicitProviderOptions, request, resolvedTarget }) => {
      if (phase !== "ready")
        throw new Error(
          'Harness "call" cannot invoke below() during or after a successful model attempt.',
        );
      phase = "running";
      try {
        const result = await bottom(
          fresh(epoch, request),
          definedFields({ explicit, explicitProviderOptions, resolvedTarget }),
        );
        phase = "succeeded";
        return result;
      } catch (error) {
        phase = "ready";
        throw error;
      }
    },
    false,
  );
};
