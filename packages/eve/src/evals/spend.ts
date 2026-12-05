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

export class EvalSpendMeter {
  readonly #ledger: RunSpendLedger | undefined;
  readonly #seenSessionUsage = new Set<string>();
  #directUsd: number | undefined;
  #judgeUsd: number | undefined;
  #sessionUsd: number | undefined;

  constructor(ledger?: RunSpendLedger) {
    this.#ledger = ledger;
  }

  get spendUsd(): number | undefined {
    if (
      this.#directUsd === undefined &&
      this.#judgeUsd === undefined &&
      this.#sessionUsd === undefined
    ) {
      return undefined;
    }
    return (this.#directUsd ?? 0) + (this.#judgeUsd ?? 0) + (this.#sessionUsd ?? 0);
  }

  recordDirect(usd: number): void {
    if (!Number.isFinite(usd) || usd < 0) {
      throw new Error("recordSpend() requires a non-negative finite number of USD.");
    }
    this.#directUsd = (this.#directUsd ?? 0) + usd;
    this.#ledger?.adjust(usd);
  }

  recordJudge(usd: number): void {
    this.#judgeUsd = (this.#judgeUsd ?? 0) + usd;
    this.#ledger?.adjust(usd);
  }

  observeSessionUsage(key: string, usd: number): void {
    if (this.#seenSessionUsage.has(key)) return;
    this.#seenSessionUsage.add(key);
    this.#sessionUsd = (this.#sessionUsd ?? 0) + usd;
    this.#ledger?.adjust(usd);
  }

  settleSessions(finalUsd: number | undefined): void {
    const before = this.#sessionUsd ?? 0;
    this.#sessionUsd = finalUsd ?? this.#sessionUsd;
    this.#ledger?.adjust((this.#sessionUsd ?? 0) - before);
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
