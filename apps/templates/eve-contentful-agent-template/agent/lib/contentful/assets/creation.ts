import { isDeepStrictEqual } from "node:util";

import type { JsonValue } from "../../json";
import { ContentfulApiError, callApi } from "../api";
/**
 * Recoverable page and asset-backed creation using reserved IDs and recorded resource progress.
 * State persistence is supplied by the caller; this module does not depend on eve.
 *
 * @packageDocumentation
 */
import { configurationKey } from "../config";
import { prepareCreation, verifyExistingCreatedEntry } from "../create";
import {
  contentfulCreateInputSchema,
  updateFieldIdSchema,
} from "../input-schemas";
import type { ContentfulCreateInput } from "../input-schemas";
import type { LocaleContext } from "../locale";
import { contentLocale } from "../locale";
import { APP_HOST } from "../model";
import type { LocalizedFields, RawEntry } from "../types";
import type { ReadAssetFile } from "./files";
import { resolveAssetFields } from "./placeholders";
import { identifyStagedFiles, prepareAssetUploads } from "./uploads";
import type { AssetUploadState } from "./uploads";
import {
  assetResults,
  creationResourcePath,
  publishAssets,
  publishCreationResource,
  readCreationResource,
  recordCreationRead,
  refreshAssets,
  reserveAssets,
  verifyCreationVersion,
} from "./workflow";
import type {
  ContentfulAssetPlan,
  CreationResource,
  CreationStage,
} from "./workflow";

/* Serializable create-only resource identities, input, and progress for explicit recovery. */
/**
 * Serializable create-only resource identities, frozen inputs, and progress retained for explicit recovery.
 */
export interface ContentfulAssetCreationPlan extends ContentfulAssetPlan {
  entry: CreationResource;
  /** Last execution failure; cleared when an explicit recovery attempt starts. */
  error: string | null;
  /** Prepared configured-locale fields with placeholders replaced by reserved asset links. */
  fields: LocalizedFields;
  /** Original parsed input with resumeFrom normalized to null. */
  input: ContentfulCreateInput;
  /** Intended terminal state; legacy plans without this field target publication. */
  publicationTarget?: "draft" | "published";
  /** Session recovery selector and prefix for reserved resource IDs. */
  recoveryId: string;
}

/* Per-resource progress; a reserved ID alone does not confirm successful creation. */
/**
 * Per-resource creation receipts; a reserved ID confirms identity allocation, while its stage confirms progress.
 */
export interface ContentfulAssetCreationResult {
  assets: {
    assetId: string;
    contentfulUrl: string;
    key: string;
    stage: CreationStage;
    upload?: Pick<AssetUploadState, "id" | "status" | "expiresAt">;
    version: number | null;
  }[];
  /** The entry reached its target, all assets are published, and no error remains. */
  complete: boolean;
  entry: {
    contentfulUrl: string;
    entryId: string;
    stage: CreationStage;
    version: number | null;
  };
  /** Operation failure or cancellation detail, rather than a thrown execution error. */
  error: string | null;
  /** created when this call wrote the entry, existing when it was already confirmed, null when no entry is confirmed. */
  outcome: "created" | "existing" | null;
  publicationTarget: "draft" | "published";
  recoveryId: string;
}

const normalize = (input: JsonValue) => {
  const parsed = contentfulCreateInputSchema.parse(input);
  return {
    ...parsed,
    fields: parsed.fields.toSorted((left, right) => {
      if (left.fieldId < right.fieldId) {
        return -1;
      }
      return left.fieldId > right.fieldId ? 1 : 0;
    }),
    resumeFrom: null,
  };
};

/**
 * Compare parsed creation inputs, ignoring only the recovery selector.
 *
 * @param left - Original or saved creation input.
 * @param right - Proposed input for the same operation.
 * @returns Whether inputs match after normalizing `resumeFrom` to null; object key order is ignored.
 * @throws {@link Error} If either input fails the creation schema.
 */
export const contentfulCreationInputsMatch = (
  left: JsonValue,
  right: JsonValue
): boolean => isDeepStrictEqual(normalize(left), normalize(right));

/**
 * Validate an entry and its asset placeholders before any resource writes.
 *
 * @param input - Page or asset-backed creation input; every declared asset key must be referenced.
 * @param recoveryId - Stable operation ID used to derive reserved entry and asset IDs.
 * @param signal - Optional cancellation during model and existing-reference reads.
 * @param localeContext - Explicit locale selection and per-operation schema cache.
 * @param readFile - Session attachment reader used to fingerprint staged files into their reserved IDs.
 * @returns A serializable plan with resolved fields and all resources marked unattempted.
 * @throws {@link Error} If input, placeholders, model fields, or existing references are invalid, or a read fails.
 * @remarks IDs are reserved locally, not created in CMA. Persist the plan before execution;
 * existing references must already be live. Page plans can have no assets and stop at draft creation.
 * Fields are validated before any attachment is read.
 */
export const prepareContentfulAssetCreation = async (
  input: JsonValue,
  recoveryId: string,
  signal?: AbortSignal,
  localeContext?: LocaleContext,
  readFile?: ReadAssetFile
): Promise<ContentfulAssetCreationPlan> => {
  const parsed = contentfulCreateInputSchema.parse(input);
  updateFieldIdSchema.parse(recoveryId);
  const prepareWith = (assets: ContentfulAssetPlan["assets"]) =>
    prepareCreation(
      contentfulCreateInputSchema.parse({
        ...parsed,
        fields: resolveAssetFields(parsed.fields, assets),
      }),
      signal,
      new Set(assets.map(({ id }) => id)),
      localeContext
    );
  let assets = reserveAssets(parsed, recoveryId);
  let prepared = await prepareWith(assets);
  const files = await identifyStagedFiles(parsed, readFile);
  if (files.size > 0) {
    assets = reserveAssets(parsed, recoveryId, files);
    prepared = await prepareWith(assets);
  }
  if (!parsed.assets && prepared.publicationTarget !== "draft") {
    throw new Error("A supporting-entry creation plan requires assets.");
  }
  return {
    assets,
    configuration: configurationKey(),
    entry: { id: `${recoveryId}-entry`, stage: "notAttempted", version: null },
    error: null,
    fields: prepared.fields,
    input: { ...parsed, resumeFrom: null },
    locale: contentLocale(localeContext),
    publicationTarget: prepared.publicationTarget,
    recoveryId,
  };
};

const refreshCreationEntry = async (
  plan: ContentfulAssetCreationPlan,
  signal?: AbortSignal
) => {
  const raw = await readCreationResource(
    creationResourcePath(plan, plan.entry, "entries"),
    plan.entry,
    signal
  );
  if (!raw) {
    return;
  }
  if (plan.entry.version === null) {
    Object.assign(
      plan.entry,
      verifyExistingCreatedEntry(raw, {
        contentTypeId: plan.input.contentTypeId,
        entryId: plan.entry.id,
        fields: plan.fields,
        publicationTarget: plan.publicationTarget ?? "published",
      })
    );
    return;
  }
  if (
    raw.sys.contentType?.sys.id !== plan.input.contentTypeId ||
    !isDeepStrictEqual(raw.fields, plan.fields)
  ) {
    throw new Error(
      `Entry ${plan.entry.id} no longer matches the requested creation.`
    );
  }
  verifyCreationVersion(raw, plan.entry, false);
  recordCreationRead(raw, plan.entry, false);
};

/**
 * Report saved resource progress without reading or writing Contentful.
 *
 * @param plan - Saved plan, including the last error and confirmed versions.
 * @param wroteEntry - Whether this call's create-only PUT wrote the entry.
 * @returns Resource IDs/stages and target; `complete` requires the target entry stage, published assets, and no error.
 * @remarks A reserved ID or in-progress stage does not confirm successful creation/publication.
 */
export const contentfulAssetCreationResult = (
  plan: ContentfulAssetCreationPlan,
  wroteEntry: boolean
): ContentfulAssetCreationResult => {
  const publicationTarget = plan.publicationTarget ?? "published";
  const complete =
    plan.entry.stage ===
      (publicationTarget === "draft" ? "created" : "published") &&
    plan.entry.version !== null &&
    plan.assets.every((asset) => asset.stage === "published") &&
    plan.error === null;
  return {
    assets: assetResults(plan),
    complete,
    entry: {
      contentfulUrl: `${APP_HOST}${creationResourcePath(plan, plan.entry, "entries")}`,
      entryId: plan.entry.id,
      stage: plan.entry.stage,
      version: plan.entry.version,
    },
    error: plan.error,
    outcome: wroteEntry
      ? "created"
      : plan.entry.version === null
        ? null
        : "existing",
    publicationTarget,
    recoveryId: plan.recoveryId,
  };
};

/**
 * Continue a saved creation, checking versions, content, and references before writes.
 *
 * @param plan - Persisted plan to reconcile and mutate; reserved resource IDs must remain stable.
 * @param save - Synchronous checkpoint callback receiving a structured clone of progress.
 * @param signal - Optional cancellation for reads, writes, and bounded processing waits.
 * @param readFile - Optional attachment reader; only needed for files not yet uploaded.
 * @param localeContext - Explicit locale selection and per-operation schema cache.
 * @returns Per-resource progress; operation failures and cancellation are reported in `error`.
 * @throws {@link Error} If saving the failure checkpoint itself fails.
 * @remarks Assets are created, processed, and published before their entry. Pages stop at
 * confirmed draft creation; supporting entries are then published. Recovery reads
 * existing resources and never overwrites them or replaces an uncertain creation. Progress
 * is not atomic with CMA writes; a failed create-only PUT can be repeated at its reserved ID
 * only through explicit recovery after a read confirms the resource is absent.
 */
export const executeContentfulAssetCreation = async (
  plan: ContentfulAssetCreationPlan,
  save: (plan: ContentfulAssetCreationPlan) => void,
  signal?: AbortSignal,
  readFile?: ReadAssetFile,
  localeContext?: LocaleContext
): Promise<ContentfulAssetCreationResult> => {
  const record = () => save(structuredClone(plan));
  plan.error = null;
  let wroteEntry = false;
  try {
    signal?.throwIfAborted();
    const prepared = await prepareCreation(
      contentfulCreateInputSchema.parse({
        ...plan.input,
        fields: resolveAssetFields(plan.input.fields, plan.assets),
      }),
      signal,
      new Set(plan.assets.map(({ id }) => id)),
      localeContext
    );
    if (
      prepared.publicationTarget !== (plan.publicationTarget ?? "published")
    ) {
      throw new Error(
        "Creation publication target no longer matches the content type. Inspect the saved operation before recovery."
      );
    }
    await refreshAssets(plan, signal, localeContext);
    if (plan.entry.stage !== "notAttempted") {
      await refreshCreationEntry(plan, signal);
    }
    record();
    const files = await prepareAssetUploads(plan, readFile, record, signal);
    await publishAssets(plan, files, record, signal, localeContext);
    if (contentfulAssetCreationResult(plan, wroteEntry).complete) {
      return contentfulAssetCreationResult(plan, wroteEntry);
    }
    signal?.throwIfAborted();
    if (plan.entry.version === null) {
      plan.entry.stage = "creating";
      record();
      try {
        const raw = await callApi<RawEntry>(
          creationResourcePath(plan, plan.entry, "entries"),
          {},
          signal,
          {
            body: JSON.stringify({ fields: plan.fields }),
            headers: {
              "Content-Type": "application/vnd.contentful.management.v1+json",
              "X-Contentful-Content-Type": plan.input.contentTypeId,
            },
            method: "PUT",
          }
        );
        if (
          raw.sys.contentType?.sys.id !== plan.input.contentTypeId ||
          !isDeepStrictEqual(raw.fields, plan.fields)
        ) {
          throw new Error("Entry creation returned unexpected content.");
        }
        verifyCreationVersion(raw, plan.entry, false);
        // SAFETY: verifyCreationVersion above checked the entry identity and positive safe-integer version.
        plan.entry.version = raw.sys.version as number;
        plan.entry.stage = "created";
        wroteEntry = true;
        record();
      } catch (error) {
        if (!(error instanceof ContentfulApiError && error.status === 409)) {
          throw error;
        }
        const existing = await callApi<RawEntry>(
          creationResourcePath(plan, plan.entry, "entries"),
          {},
          signal
        );
        const verified = verifyExistingCreatedEntry(existing, {
          contentTypeId: plan.input.contentTypeId,
          entryId: plan.entry.id,
          fields: plan.fields,
          publicationTarget: prepared.publicationTarget,
        });
        plan.entry.version = verified.version;
        plan.entry.stage = verified.stage;
        record();
      }
    }
    if (
      prepared.publicationTarget === "published" &&
      plan.entry.stage !== "published"
    ) {
      await publishCreationResource(
        plan,
        plan.entry,
        "entries",
        record,
        signal
      );
    }
  } catch (error) {
    plan.error = error instanceof Error ? error.message : String(error);
    record();
  }
  return contentfulAssetCreationResult(plan, wroteEntry);
};
