import { randomBytes } from "node:crypto";
import { MAX_OPEN_HOLDS } from "./goal-ids.ts";
import { log } from "./log.ts";

export { MAX_OPEN_HOLDS };

export interface GoalRef {
  readonly slug: string;
  readonly teamId?: string;
  readonly scopeId?: string;
}

export interface GoalSpend {
  readonly spentUsdMicros: number;
  readonly heldUsdMicros: number;
  readonly openHolds: number;
  readonly sandboxFloorUsdMicros?: number;
}

export interface OpenHold {
  readonly holdId: string;
  readonly usdMicros: number;
  readonly generationId: string | null;
  readonly openedAt: string;
}

export type HoldResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "budget_exceeded" | "too_many_holds" | "not_running" | "unavailable";
      readonly detail?: string;
    };

export interface HoldRetryBudget {
  readonly deadlineMs: number;
  contendedAttempt: number;
}

export interface GoalCallSpendStore<TRef extends GoalRef = GoalRef> {
  hold(
    goal: TRef,
    hold: {
      readonly holdId: string;
      readonly usdMicros: number;
      readonly budgetUsdMicros: number;
      readonly retry?: HoldRetryBudget;
    },
    signal?: AbortSignal,
  ): Promise<HoldResult>;
  attach(goal: TRef, holdId: string, generationId: string): Promise<void>;
  settle(
    goal: TRef,
    holdId: string,
    cost: { readonly usdMicros: number; readonly estimated?: boolean },
  ): Promise<GoalSpend>;
  release(goal: TRef, holdId: string): Promise<void>;
  openHolds(goal: TRef): Promise<readonly OpenHold[]>;
  raiseSandboxSpend(goal: TRef, usdMicros: number): Promise<GoalSpend>;
  read(goal: TRef): Promise<GoalSpend>;
}

export interface MeteredCall {
  generation(id: string): Promise<void>;
  refused(): Promise<void>;
}

export interface GatewayCallMeter {
  open(call: {
    readonly modelId: string;
    readonly prompt: unknown;
    readonly maxOutputTokens: number | undefined;
    readonly abortSignal?: AbortSignal;
  }): Promise<MeteredCall>;
}

export type CallCostLookup = (generationId: string) => Promise<number | null>;

export interface CallPriceEntry {
  readonly highestPrice?: { readonly input: number; readonly output: number } | null;
  readonly maxOutputTokens?: number | null;
}

export const STALE_RESERVATION_MS = 15 * 60_000;

export const STALE_GENERATION_MS = 60 * 60_000;

export const OPEN_RETRY_TIMEOUT_MS = 3 * 60_000;
const BUDGET_WAIT_MIN_MS = 3_000;
const BUDGET_WAIT_SPAN_MS = 4_000;

const BYTES_PER_TOKEN = 3;
const TOKENS_PER_FILE = 5_000;

export function estimatePromptTokens(prompt: unknown): number {
  let files = 0;
  const text = JSON.stringify(prompt, (_key, value: unknown) => {
    const type =
      value !== null && typeof value === "object" ? (value as { type?: unknown }).type : undefined;
    if (type !== "file" && type !== "reasoning-file") return value;
    files += 1;
    return null;
  });
  return Math.ceil(Buffer.byteLength(text ?? "") / BYTES_PER_TOKEN) + files * TOKENS_PER_FILE;
}

export function callReservation(
  entry: CallPriceEntry | undefined,
  call: { readonly prompt: unknown; readonly maxOutputTokens: number | undefined },
): number | null {
  const outputTokens = call.maxOutputTokens ?? entry?.maxOutputTokens;
  if (!entry?.highestPrice || !outputTokens) return null;
  const { input, output } = entry.highestPrice;
  return Math.max(
    1,
    Math.ceil((estimatePromptTokens(call.prompt) * input + outputTokens * output) * 1_000_000),
  );
}

export class GoalCallRefused extends Error {
  readonly code: string;
  constructor(slug: string, code: string) {
    super(`Goal "${slug}" can't make this model call (${code}).`);
    this.name = "GoalCallRefused";
    this.code = code;
  }
}

export function abortErrorOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortErrorOf(signal);
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortErrorOf(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortErrorOf(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function sleepWithinDeadline(opts: {
  readonly delayMs: number;
  readonly deadlineMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  throwIfAborted(opts.signal);
  const remainingMs = opts.deadlineMs - opts.now();
  if (remainingMs <= 0) return false;
  await opts.sleep(Math.min(opts.delayMs, remainingMs), opts.signal);
  throwIfAborted(opts.signal);
  return opts.now() < opts.deadlineMs;
}

function isHoldStale(hold: OpenHold, nowMs: number): boolean {
  const ttlMs = hold.generationId !== null ? STALE_GENERATION_MS : STALE_RESERVATION_MS;
  const openedAt = Date.parse(hold.openedAt);
  return Number.isFinite(openedAt) && nowMs - openedAt >= ttlMs;
}

export async function settleOpenHolds(
  deps: {
    readonly store: GoalCallSpendStore;
    readonly costOf: CallCostLookup;
    readonly now?: () => number;
  },
  goal: GoalRef,
): Promise<GoalSpend | null> {
  const holds = await deps.store.openHolds(goal);
  if (holds.length === 0) return null;
  const known = holds.flatMap((hold) =>
    hold.generationId === null ? [] : [{ hold, generationId: hold.generationId }],
  );
  const costs = await Promise.all(known.map(({ generationId }) => deps.costOf(generationId)));
  const settledIds = new Set<string>();
  let latest: GoalSpend | null = null;
  for (const [index, { hold }] of known.entries()) {
    const usdMicros = costs[index];
    if (usdMicros === null || usdMicros === undefined) continue;
    latest = await deps.store.settle(goal, hold.holdId, { usdMicros });
    settledIds.add(hold.holdId);
  }
  const nowMs = (deps.now ?? Date.now)();
  const maybeStale = holds.some((hold) => !settledIds.has(hold.holdId) && isHoldStale(hold, nowMs));
  if (!maybeStale) return latest;
  const currentHolds = known.length > 0 ? await deps.store.openHolds(goal) : holds;
  for (const hold of currentHolds) {
    if (settledIds.has(hold.holdId) || !isHoldStale(hold, nowMs)) continue;
    const openedAt = Date.parse(hold.openedAt);
    log("goal.spend.stale_reservation_settled", {
      slug: goal.slug,
      holdId: hold.holdId,
      reservedUsdMicros: hold.usdMicros,
      hasGeneration: hold.generationId !== null,
      ageMs: nowMs - openedAt,
    });
    latest = await deps.store.settle(goal, hold.holdId, {
      usdMicros: hold.usdMicros,
      estimated: true,
    });
  }
  return latest;
}

export interface SharedGoalCallMeterDeps {
  readonly store: GoalCallSpendStore;
  readonly costOf: CallCostLookup;
  readonly entryOf: (modelId: string) => Promise<CallPriceEntry | undefined>;
  readonly budgetOf?: (opts?: { readonly refresh?: boolean }) => Promise<number | null>;
  readonly beforeHold?: (ctx: {
    readonly signal?: AbortSignal;
    readonly retry: HoldRetryBudget;
  }) => Promise<void>;
  readonly confirm?: (
    budgetUsdMicros: number,
  ) => Promise<"send" | "budget_changed" | "not_running">;
  readonly onCallNamed?: (generationId: string, holdId: string) => void;
  readonly onBudgetExhausted?: () => Promise<void>;
  readonly settleBeforeHold?: boolean;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly random?: () => number;
}

export function createGoalCallMeter(
  deps: SharedGoalCallMeterDeps,
  goal: GoalRef,
): GatewayCallMeter {
  const { slug } = goal;
  return {
    async open(call) {
      throwIfAborted(call.abortSignal);
      const usdMicros = callReservation(await deps.entryOf(call.modelId), call);
      if (usdMicros === null) throw new GoalCallRefused(slug, "unknown_price");
      const now = deps.now ?? Date.now;
      const sleep = deps.sleep ?? defaultSleep;
      const random = deps.random ?? Math.random;
      const deadlineMs = now() + OPEN_RETRY_TIMEOUT_MS;
      const retry: HoldRetryBudget = { deadlineMs, contendedAttempt: 0 };
      let prepared = deps.beforeHold === undefined;
      let needsSettle = deps.settleBeforeHold ?? true;
      let settledSinceLastHold = false;
      let refreshBudget = false;

      for (;;) {
        throwIfAborted(call.abortSignal);
        if (!prepared) {
          await deps.beforeHold!({ signal: call.abortSignal, retry });
          prepared = true;
        }

        if (needsSettle) {
          await settleOpenHolds({ store: deps.store, costOf: deps.costOf, now }, goal);
          needsSettle = false;
          settledSinceLastHold = true;
        }

        throwIfAborted(call.abortSignal);
        const budgetUsdMicros = deps.budgetOf
          ? await deps.budgetOf(refreshBudget ? { refresh: true } : undefined)
          : 0;
        refreshBudget = false;
        if (deps.budgetOf && budgetUsdMicros === null) throw new GoalCallRefused(slug, "no_budget");
        const holdId = randomBytes(12).toString("hex");
        const held = await deps.store.hold(
          goal,
          { holdId, usdMicros, budgetUsdMicros: budgetUsdMicros ?? 0, retry },
          call.abortSignal,
        );

        if (held.ok) {
          if (deps.confirm) {
            let verdict: "send" | "budget_changed" | "not_running";
            try {
              verdict = await deps.confirm(budgetUsdMicros ?? 0);
            } catch (error) {
              try {
                await deps.store.release(goal, holdId);
              } catch (releaseError) {
                log("goal.spend.release_failed", {
                  slug,
                  holdId,
                  reason: "confirm_error",
                  error:
                    releaseError instanceof Error ? releaseError.message : String(releaseError),
                });
              }
              throw error;
            }
            if (verdict === "budget_changed") {
              await deps.store.release(goal, holdId);
              if (now() >= deadlineMs) throw new GoalCallRefused(slug, "budget_exceeded");
              settledSinceLastHold = false;
              continue;
            }
            if (verdict === "not_running") {
              await deps.store.release(goal, holdId);
              throw new GoalCallRefused(slug, "not_running");
            }
          }
          return {
            generation: async (generationId) => {
              deps.onCallNamed?.(generationId, holdId);
              try {
                await deps.store.attach(goal, holdId, generationId);
              } catch (error) {
                const code = error instanceof GoalCallRefused ? error.code : String(error);
                log("goal.spend.not_recorded", { slug, holdId, kind: "generation", code });
              }
            },
            refused: async () => {
              try {
                await deps.store.release(goal, holdId);
              } catch (error) {
                const code = error instanceof GoalCallRefused ? error.code : String(error);
                log("goal.spend.not_recorded", { slug, holdId, kind: "refused", code });
              }
            },
          };
        }

        if (held.code === "budget_exceeded") {
          if (!settledSinceLastHold) {
            await settleOpenHolds({ store: deps.store, costOf: deps.costOf, now }, goal);
            settledSinceLastHold = true;
            if (now() >= deadlineMs) throw new GoalCallRefused(slug, held.detail ?? held.code);
            continue;
          }
          const latest = await deps.store.read(goal);
          if (latest.openHolds > 0) {
            const within = await sleepWithinDeadline({
              delayMs: BUDGET_WAIT_MIN_MS + random() * BUDGET_WAIT_SPAN_MS,
              deadlineMs,
              now,
              sleep,
              signal: call.abortSignal,
            });
            if (!within) throw new GoalCallRefused(slug, held.detail ?? held.code);
            needsSettle = true;
            refreshBudget = true;
            continue;
          }
          const latestBudget = deps.budgetOf ? await deps.budgetOf({ refresh: true }) : null;
          if (latestBudget !== null && latest.spentUsdMicros + usdMicros <= latestBudget) {
            if (now() >= deadlineMs) throw new GoalCallRefused(slug, held.detail ?? held.code);
            settledSinceLastHold = false;
            continue;
          }
          await deps.onBudgetExhausted?.();
          throw new GoalCallRefused(slug, held.detail ?? held.code);
        }

        throw new GoalCallRefused(slug, held.detail ?? held.code);
      }
    },
  };
}
