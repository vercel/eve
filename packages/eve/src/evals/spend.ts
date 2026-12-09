import type { EveEvalSpendSummary } from "#evals/types.js";

export class EvalSpendCapExceededError extends Error {
  readonly maxSpendUsd: number;

  constructor(maxSpendUsd: number) {
    super(`Eval spend cap of $${maxSpendUsd} reached; the run was stopped.`);
    this.name = "EvalSpendCapExceededError";
    this.maxSpendUsd = maxSpendUsd;
  }
}

export class RunSpendLedger {
  readonly #maxSpendUsd: number | undefined;
  readonly #onCapReached: (error: EvalSpendCapExceededError) => void;
  #totalUsd = 0;
  #capReached = false;

  constructor(input: {
    readonly maxSpendUsd: number | undefined;
    readonly onCapReached: (error: EvalSpendCapExceededError) => void;
  }) {
    this.#maxSpendUsd = input.maxSpendUsd;
    this.#onCapReached = input.onCapReached;
  }

  get capReached(): boolean {
    return this.#capReached;
  }

  adjust(deltaUsd: number): void {
    this.#totalUsd += deltaUsd;
    if (this.#capReached || this.#maxSpendUsd === undefined || this.#totalUsd < this.#maxSpendUsd) {
      return;
    }
    this.#capReached = true;
    this.#onCapReached(new EvalSpendCapExceededError(this.#maxSpendUsd));
  }
}

export interface SessionSpendObserver {
  sessionUsage(sessionId: string, key: string, usd: number): void;
  childOpened(sessionId: string): void;
}

function isSpendUsd(usd: number): boolean {
  return Number.isFinite(usd) && usd >= 0;
}

export class EvalSpendMeter implements SessionSpendObserver {
  readonly #ledger: RunSpendLedger | undefined;
  readonly #seenSessionUsage = new Set<string>();
  readonly #sessionUsd = new Map<string, number>();
  readonly #openedChildren = new Set<string>();
  #directUsd: number | undefined;
  #judgeUsd: number | undefined;
  #settledSessionsUsd: number | undefined;

  constructor(ledger?: RunSpendLedger) {
    this.#ledger = ledger;
  }

  get spendUsd(): number | undefined {
    const sessionsUsd = this.#sessionsUsd();
    if (
      this.#directUsd === undefined &&
      this.#judgeUsd === undefined &&
      sessionsUsd === undefined
    ) {
      return undefined;
    }
    return (this.#directUsd ?? 0) + (this.#judgeUsd ?? 0) + (sessionsUsd ?? 0);
  }

  recordDirect(usd: number): void {
    if (!isSpendUsd(usd)) {
      throw new Error("recordSpend() requires a non-negative finite number of USD.");
    }
    this.#directUsd = (this.#directUsd ?? 0) + usd;
    this.#ledger?.adjust(usd);
  }

  recordJudge(usd: number): void {
    if (!isSpendUsd(usd)) return;
    this.#judgeUsd = (this.#judgeUsd ?? 0) + usd;
    this.#ledger?.adjust(usd);
  }

  sessionUsage(sessionId: string, key: string, usd: number): void {
    const usageKey = `${sessionId}:${key}`;
    if (this.#seenSessionUsage.has(usageKey)) return;
    this.#seenSessionUsage.add(usageKey);
    if (!isSpendUsd(usd) || this.#settledSessionsUsd !== undefined) return;
    this.#sessionUsd.set(sessionId, (this.#sessionUsd.get(sessionId) ?? 0) + usd);
    if (!this.#openedChildren.has(sessionId)) this.#ledger?.adjust(usd);
  }

  childOpened(sessionId: string): void {
    if (this.#openedChildren.has(sessionId)) return;
    this.#openedChildren.add(sessionId);
    if (this.#settledSessionsUsd !== undefined) return;
    this.#ledger?.adjust(-(this.#sessionUsd.get(sessionId) ?? 0));
  }

  settleSessions(finalUsd: number | undefined): void {
    if (finalUsd === undefined || !isSpendUsd(finalUsd)) return;
    const before = this.#sessionsUsd() ?? 0;
    this.#settledSessionsUsd = finalUsd;
    this.#ledger?.adjust(finalUsd - before);
  }

  #sessionsUsd(): number | undefined {
    if (this.#settledSessionsUsd !== undefined) return this.#settledSessionsUsd;
    let total: number | undefined;
    for (const [sessionId, usd] of this.#sessionUsd) {
      if (!this.#openedChildren.has(sessionId)) total = (total ?? 0) + usd;
    }
    return total;
  }
}

export function summarizeSpend(input: {
  readonly results: readonly { readonly spendUsd?: number }[];
  readonly maxSpendUsd: number | undefined;
  readonly capExceeded: boolean;
  readonly skippedDueToCap: number;
}): EveEvalSpendSummary {
  return {
    totalUsd: input.results.reduce((total, result) => total + (result.spendUsd ?? 0), 0),
    maxSpendUsd: input.maxSpendUsd,
    capExceeded: input.capExceeded,
    skippedDueToCap: input.skippedDueToCap,
    unpricedEvals: input.results.filter((result) => result.spendUsd === undefined).length,
  };
}
