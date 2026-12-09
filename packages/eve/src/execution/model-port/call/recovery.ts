import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import {
  defineHarness,
  type Harness,
  type InternalHarnessCallContext,
  type HarnessCallRequest,
  type HarnessDefinition,
} from "#shared/harness-definition.js";
import {
  extractMaxOutputTokensRejection,
  RunBoundaryError,
} from "#execution/model-port/call/errors.js";

const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
const MIN_MAX_OUTPUT_TOKENS = 4_096;
const OUTPUT_WINDOW_HEADROOM_TOKENS = 4_096;

export function resolveMaxOutputTokens(
  contextWindowTokens: number | undefined,
  estimatedInputTokens: number,
  override: number | null | undefined,
  defaultTarget = DEFAULT_MAX_OUTPUT_TOKENS,
): number | undefined {
  if (override === null) return undefined;
  const requested = override === undefined || Number.isNaN(override) ? defaultTarget : override;
  const target = Math.max(1, Math.min(requested, defaultTarget));
  if (contextWindowTokens === undefined || !(contextWindowTokens > 0)) return target;
  const windowCap = Math.max(MIN_MAX_OUTPUT_TOKENS, Math.floor(contextWindowTokens / 4));
  const available = contextWindowTokens - estimatedInputTokens;
  if (!(available > 0)) {
    return Math.max(1, Math.min(target, MIN_MAX_OUTPUT_TOKENS, contextWindowTokens));
  }
  const preferred = available - OUTPUT_WINDOW_HEADROOM_TOKENS;
  const headroomCap =
    preferred >= MIN_MAX_OUTPUT_TOKENS ? preferred : Math.min(MIN_MAX_OUTPUT_TOKENS, available);
  return Math.max(1, Math.min(target, windowCap, headroomCap, contextWindowTokens));
}

export function nextMaxOutputTokensOverride(
  error: unknown,
  currentOverride: number | null | undefined,
  attemptedMaxOutputTokens: number | undefined,
): { readonly next: number | null; readonly maxAllowed?: number } | undefined {
  if (currentOverride === null) return undefined;
  const rejection = extractMaxOutputTokensRejection(error);
  if (rejection === undefined) return undefined;
  const { maxAllowed } = rejection;
  const next =
    maxAllowed !== undefined &&
    (attemptedMaxOutputTokens === undefined || maxAllowed < attemptedMaxOutputTokens) &&
    maxAllowed !== currentOverride
      ? maxAllowed
      : null;
  return { next, ...(maxAllowed !== undefined && { maxAllowed }) };
}

export interface RecoveryState {
  readonly counts: Map<string, number>;
  lastRule?: string;
}

export interface RecoveryRule {
  readonly name: string;
  readonly once?: true;
  readonly transport?: true;
  readonly initial?: (ctx: InternalHarnessCallContext) => Partial<HarnessCallRequest> | undefined;
  readonly recover: (
    ctx: InternalHarnessCallContext,
    error: unknown,
    plan: Readonly<RecoveryState>,
  ) => Partial<HarnessCallRequest> | undefined | Promise<Partial<HarnessCallRequest> | undefined>;
}

const recoveryRules = new WeakMap<HarnessDefinition, RecoveryRule>();

export function recoveryLayer(rule: RecoveryRule): Harness {
  const harness = defineHarness({ name: rule.name });
  recoveryRules.set(harness.layers[0]!, rule);
  return harness;
}

export function recoveryRuleOf(definition: HarnessDefinition): RecoveryRule | undefined {
  return recoveryRules.get(definition);
}

export interface RecoverySpan {
  readonly rules: RecoveryRule[];
  overrides: HarnessCallRequest;
}

export async function recoverCall<TResult>(
  span: RecoverySpan,
  state: RecoveryState,
  base: InternalHarnessCallContext,
  initial: HarnessCallRequest,
  bottom: (request: HarnessCallRequest) => Promise<TResult>,
): Promise<TResult> {
  let prepared = initial;
  for (const rule of span.rules) {
    const patch = rule.initial?.({ ...base, request: prepared });
    if (patch !== undefined) prepared = { ...prepared, ...patch };
  }
  let request = { ...prepared, ...span.overrides };
  for (;;) {
    base.abortSignal?.throwIfAborted();
    try {
      return await bottom(request);
    } catch (error) {
      throwIfSessionStreamDead(error);
      if (error instanceof RunBoundaryError) throw error;
      base.abortSignal?.throwIfAborted();
      const ctx = { ...base, request };
      let handled = false;
      for (const rule of span.rules) {
        const patch = await rule.recover(ctx, error, state);
        if (patch === undefined) continue;
        state.counts.set(rule.name, (state.counts.get(rule.name) ?? 0) + 1);
        handled = true;
        if (rule.transport !== true) {
          state.lastRule = rule.name;
          if (rule.once !== true) span.overrides = { ...span.overrides, ...patch };
          request = { ...prepared, ...span.overrides, ...patch };
        }
        break;
      }
      if (!handled) throw error;
    }
  }
}
