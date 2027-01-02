import { addTokenUsage, addUsageByModel } from "#shared/token-usage-math.js";
import type { TokenUsage, UsageByModel } from "#shared/token-usage.js";

export interface RunUsageTally {
  record(turnUsage: TokenUsage, byModel?: UsageByModel): void;
  total(): TokenUsage | undefined;
  byModel(): UsageByModel | undefined;
}

export function createRunUsageTally(onRecord?: () => void): RunUsageTally {
  let spent: TokenUsage | undefined;
  let spentByModel: UsageByModel | undefined;
  return {
    byModel: () => spentByModel,
    record(turnUsage, byModel) {
      spent = spent === undefined ? turnUsage : addTokenUsage(spent, turnUsage);
      if (byModel !== undefined) spentByModel = addUsageByModel(spentByModel, byModel);
      onRecord?.();
    },
    total: () => spent,
  };
}
