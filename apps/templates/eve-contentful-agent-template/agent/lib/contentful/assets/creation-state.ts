import type { JsonValue } from "../../json";
import { defineState } from "../../state";
/**
 * eve session persistence for page and asset-backed creation, replay reporting, and explicit recovery.
 *
 * @packageDocumentation
 */
import { configurationKey } from "../config";
import type { ContentfulCreationResult } from "../create";
import { createContentfulEntry, creationOperationId } from "../create";
import { contentfulCreateInputSchema } from "../input-schemas";
import type { LocaleContext } from "../locale";
import { contentLocale } from "../locale";
import { pageKindInSpace, QUERY_SPACES } from "../model";
import {
  contentfulAssetCreationResult,
  contentfulCreationInputsMatch,
  executeContentfulAssetCreation,
  prepareContentfulAssetCreation,
} from "./creation";
import type {
  ContentfulAssetCreationResult,
  ContentfulAssetCreationPlan,
} from "./creation";
import type { ReadAssetFile } from "./files";

const creations = defineState<Record<string, ContentfulAssetCreationPlan>>(
  "contentful.asset-creations",
  () => ({})
);

/**
 * Create or explicitly recover a page draft or supporting entry within the current eve session.
 *
 * @param input - Creation input; `resumeFrom` selects an existing operation with identical inputs.
 * @param sessionId - Session identity used with the turn ID and inputs to derive a replay-stable ID.
 * @param turnId - Current turn ID; survives step replay even when a retried tool call receives a new call ID.
 * @param signal - Optional cancellation passed to preparation and resource execution.
 * @param readFile - Optional session-scoped attachment reader, supplied by the tool adapter.
 * @param localeContext - Explicit locale selection and per-operation schema cache.
 * @returns A direct result for supporting entries without assets, or saved per-resource creation progress.
 * @throws {@link Error} If inputs/IDs are invalid, recovery is unknown or mismatched, or preparation/state access fails.
 * @remarks Page and asset-backed replays within the same turn report saved progress; only
 * `resumeFrom` opts into recovery. Supporting entries without assets delegate directly
 * to creation with a replay-stable entry ID derived from session, turn, and inputs. Every page uses saved state.
 * State keys, ID construction, and saved inputs must remain compatible across redeploys.
 * Saved execution reports operation failures in its result.
 */
export const createContentfulEntryWithAssets = async (
  input: JsonValue,
  sessionId: string,
  turnId: string,
  signal?: AbortSignal,
  readFile?: ReadAssetFile,
  localeContext?: LocaleContext
): Promise<ContentfulCreationResult | ContentfulAssetCreationResult> => {
  const parsed = contentfulCreateInputSchema.parse(input);
  if (!(sessionId && turnId)) {
    throw new Error("Recoverable creation requires a session and turn ID.");
  }
  const operationId = creationOperationId(parsed, { sessionId, turnId });
  if (
    parsed.assets === null &&
    parsed.resumeFrom === null &&
    !pageKindInSpace(QUERY_SPACES[parsed.space], parsed.contentTypeId)
  ) {
    return createContentfulEntry(
      parsed,
      signal,
      localeContext,
      `${operationId}-entry`
    );
  }
  const recoveryId = parsed.resumeFrom ?? operationId;
  let plan = creations.get()[recoveryId];
  if (parsed.resumeFrom && !plan) {
    throw new Error(
      "Unknown recoveryId in this session. Do not create a replacement; inspect the returned Contentful IDs."
    );
  }
  if (plan && !contentfulCreationInputsMatch(plan.input, parsed)) {
    throw new Error(
      "Recovery inputs differ from the original creation. Use identical fields and assets; do not change the saved operation."
    );
  }
  if (
    plan &&
    (plan.configuration !== configurationKey() ||
      plan.locale !== contentLocale(localeContext))
  ) {
    throw new Error(
      "Contentful configuration or locale changed. Inspect existing resources before starting a new operation."
    );
  }
  if (plan && parsed.resumeFrom === null) {
    return contentfulAssetCreationResult(plan, false);
  }
  const save = (value: ContentfulAssetCreationPlan) =>
    creations.update((current) => ({
      ...current,
      [recoveryId]: structuredClone(value),
    }));
  const reads = new Map<string, Promise<Uint8Array>>();
  const readOnce: ReadAssetFile | undefined =
    readFile &&
    ((path) => {
      const read = reads.get(path) ?? readFile(path);
      reads.set(path, read);
      return read;
    });
  if (!plan) {
    plan = await prepareContentfulAssetCreation(
      parsed,
      recoveryId,
      signal,
      localeContext,
      readOnce
    );
    save(plan);
  }
  return executeContentfulAssetCreation(
    structuredClone(plan),
    save,
    signal,
    readOnce,
    localeContext
  );
};
