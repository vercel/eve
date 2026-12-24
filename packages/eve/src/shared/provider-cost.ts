import { isObject } from "#shared/guards.js";

export interface ProviderCosts {
  readonly costUsd?: number;
  readonly marketCostUsd?: number;
}

export function parseNonNegativeUsd(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

export function extractProviderCosts(
  providerMetadata: Readonly<Record<string, unknown>> | undefined,
): ProviderCosts {
  if (providerMetadata === undefined) return {};
  const gateway = isObject(providerMetadata.gateway) ? providerMetadata.gateway : undefined;
  const gatewayCost = gateway === undefined ? undefined : parseNonNegativeUsd(gateway.cost);
  const marketCostUsd =
    gateway === undefined ? undefined : parseNonNegativeUsd(gateway.marketCost);
  let costUsd = gatewayCost;
  if (costUsd === undefined) {
    const openrouter = isObject(providerMetadata.openrouter)
      ? providerMetadata.openrouter
      : undefined;
    const openrouterUsage =
      openrouter !== undefined && isObject(openrouter.usage) ? openrouter.usage : undefined;
    costUsd =
      openrouterUsage === undefined ? undefined : parseNonNegativeUsd(openrouterUsage.cost);
  }
  return {
    ...(costUsd !== undefined && { costUsd }),
    ...(marketCostUsd !== undefined && { marketCostUsd }),
  };
}
