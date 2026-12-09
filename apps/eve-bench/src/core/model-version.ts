import { GATEWAY_BASE_URL } from "../harnesses/pi/plan.ts";

/**
 * A model as the AI Gateway catalog describes it when a run starts. Gateway IDs such as
 * `openai/gpt-6-luna` are aliases, and responses echo the alias, so the catalog's release
 * date and knowledge cutoff are the only record of which model an ID pointed to.
 */
export interface ModelVersion {
  readonly id: string;
  readonly released: string;
  readonly knowledge?: string;
}

export const MODEL_CATALOG_URL = `${GATEWAY_BASE_URL}/models`;

export async function resolveModelVersion(
  model: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelVersion> {
  const response = await fetchImpl(MODEL_CATALOG_URL, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    throw new Error(
      `The AI Gateway model catalog returned HTTP ${response.status}; cannot record which ${model} this run measures.`,
    );
  }
  const catalog = (await response.json()) as { data?: unknown };
  const entry = Array.isArray(catalog.data)
    ? (catalog.data as { id?: unknown; released?: unknown; knowledge?: unknown }[]).find(
        (item) => item?.id === model,
      )
    : undefined;
  if (!entry)
    throw new Error(
      `${model} is not in the AI Gateway model catalog (${MODEL_CATALOG_URL}); pass a catalog model ID.`,
    );
  if (typeof entry.released !== "number" || !Number.isFinite(entry.released)) {
    throw new Error(
      `The AI Gateway catalog has no release date for ${model}; cannot record which model this run measures.`,
    );
  }
  const version: { id: string; released: string; knowledge?: string } = {
    id: model,
    released: new Date(entry.released * 1000).toISOString().slice(0, 10),
  };
  if (typeof entry.knowledge === "string" && entry.knowledge) version.knowledge = entry.knowledge;
  return version;
}

/** Comparable identity: results match only when the same ID pointed to the same catalog release. */
export function modelVersionKey(version: ModelVersion | undefined): string | undefined {
  return version
    ? `${version.id}@${version.released}${version.knowledge ? `/knowledge-${version.knowledge}` : ""}`
    : undefined;
}

export function formatModelVersion(version: ModelVersion | undefined, model: string): string {
  if (!version) return model;
  return `${model} (released ${version.released}${version.knowledge ? `, knowledge ${version.knowledge}` : ""})`;
}
