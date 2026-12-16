import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { JsonValue } from "../json";
import { isObject } from "../values";
import { ContentfulApiError, callApi } from "./api";
import { environmentId } from "./config";
/**
 * Validate page drafts or supporting entries; direct creation publishes supporting entries only.
 *
 * @packageDocumentation
 */
import { isLive } from "./content";
import {
  updateLinks,
  validateUpdateChange,
  validateUpdateReferences,
} from "./field-validation";
import { contentfulCreateInputSchema } from "./input-schemas";
import type { ContentfulCreateInput } from "./input-schemas";
import type { LocaleContext } from "./locale";
import { fieldLocale } from "./locale";
import type { ContentfulSpaceId } from "./model";
import {
  APP_HOST,
  CONTENTFUL_ID,
  pageKindInSpace,
  QUERY_SPACES,
  spacePath,
} from "./model";
import type { LocalizedFields, RawContentType, RawEntry } from "./types";

/* Validated creation payload; producing it performs reads but no writes. */
interface PreparedCreation {
  base: string;
  fields: Record<
    string,
    Record<string, ContentfulCreateInput["fields"][number]["value"]>
  >;
  publicationTarget: "draft" | "published";
  spaceId: ContentfulSpaceId;
}

/* The confirmed new identity, retained even when its publication is uncertain. */
interface CreatedEntryIdentity {
  contentfulUrl: string;
  contentTypeId: string;
  entryId: string;
  environmentId: string;
  outcome: "created" | "existing";
  spaceId: ContentfulSpaceId;
}

/* Creation succeeded in both branches; only `published` confirms publication. */
/**
 * Confirmed new entry identity with either a verified publication receipt or an explicitly uncertain publication outcome.
 */
export type ContentfulCreationResult = CreatedEntryIdentity &
  (
    | { publication: "published"; version: number | undefined }
    | { error: string; publication: "unconfirmed"; version: number | null }
  );

/**
 * Validate page draft or supporting-entry creation without making writes.
 *
 * @param input - Parsed creation input with asset placeholders already replaced by reserved links.
 * @param signal - Optional cancellation for model/reference reads and preflight checks.
 * @param pendingAssets - Reserved assets owned by this operation; exempt from live-target lookup.
 * @param localeContext - Explicit locale selection and per-operation schema cache.
 * @returns A localized field payload, environment path, and configured space ID.
 * @throws {@link Error} If supplied fields/references are invalid, a supporting entry is incomplete, or a read fails.
 * @remarks Only explicitly configured component types bypass draft creation. Pages may omit required fields,
 * including all fields. Supplied values are still validated. External references
 * must already be live; this function does not publish their pending changes.
 */
export const prepareCreation = async (
  input: ContentfulCreateInput,
  signal?: AbortSignal,
  pendingAssets: ReadonlySet<string> = new Set(),
  localeContext?: LocaleContext
): Promise<PreparedCreation> => {
  signal?.throwIfAborted();
  const spaceId = QUERY_SPACES[input.space];
  const publicationTarget = pageKindInSpace(spaceId, input.contentTypeId)
    ? "draft"
    : "published";
  if (publicationTarget === "published" && input.fields.length === 0) {
    throw new Error("Supporting-entry creation requires at least one field.");
  }
  const base = spacePath(spaceId);
  const model = await callApi<RawContentType>(
    `${base}/content_types/${input.contentTypeId}`,
    {},
    signal
  );
  if (model.sys.id !== input.contentTypeId) {
    throw new Error(
      "Contentful returned a different content type than requested."
    );
  }
  const changes = input.fields.map((field) => ({
    ...field,
    operation: "set" as const,
  }));
  for (const field of model.fields) {
    if (
      publicationTarget === "published" &&
      field.required &&
      !changes.some((change) => change.fieldId === field.id)
    ) {
      throw new Error(
        `Required field ${field.id} must be supplied before creation.`
      );
    }
  }
  for (const change of changes) {
    const field = model.fields.find(({ id }) => id === change.fieldId);
    if (!field) {
      throw new Error(
        `Unknown field ${change.fieldId} on content type ${input.contentTypeId}.`
      );
    }
    validateUpdateChange(field, change, {
      contentTypeId: input.contentTypeId,
      operation: "create",
      space: input.space,
    });
  }
  const allLinks = changes.flatMap(updateLinks);
  if (
    new Set(allLinks.map((link) => `${link.sys.linkType}:${link.sys.id}`))
      .size > 100
  ) {
    throw new Error("Creation fields exceed 100 distinct references.");
  }
  await validateUpdateReferences(
    base,
    model,
    changes,
    signal,
    true,
    pendingAssets
  );
  signal?.throwIfAborted();
  return {
    base,
    fields: Object.fromEntries(
      input.fields.map(({ fieldId, value }) => [
        fieldId,
        {
          [fieldLocale(
            model.fields.find((field) => field.id === fieldId) ?? {},
            localeContext
          )]: value,
        },
      ])
    ),
    publicationTarget,
    spaceId,
  };
};

const compareFieldIds = (
  left: { fieldId: string },
  right: { fieldId: string }
): number => {
  if (left.fieldId < right.fieldId) {
    return -1;
  }
  return left.fieldId > right.fieldId ? 1 : 0;
};

const canonicalJson = (value: JsonValue): JsonValue => {
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .toSorted()
        .map((key) => [key, canonicalJson(value[key])])
    );
  }
  return value;
};

/**
 * Derives a replay-stable Contentful operation ID from optional session/turn scope and canonical creation inputs.
 *
 * @param input - Parsed creation input whose target space, content type, fields, and assets identify the operation.
 * @param scope - Optional session and turn identifiers scoping the operation so distinct turns get distinct IDs.
 * @returns A `contentful-` prefixed identifier valid as a Contentful resource ID prefix.
 */
export const creationOperationId = (
  input: ContentfulCreateInput,
  scope?: { sessionId: string; turnId: string }
): string => {
  const normalized = {
    assets: input.assets
      ? input.assets.map((asset) => canonicalJson(asset))
      : null,
    contentTypeId: input.contentTypeId,
    fields: input.fields
      .toSorted(compareFieldIds)
      .map(({ fieldId, value }) => ({
        fieldId,
        value: canonicalJson(value),
      })),
    space: input.space,
  };
  const payload = scope
    ? [scope.sessionId, scope.turnId, normalized]
    : [normalized];
  return `contentful-${createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 32)}`;
};

/**
 * Confirmed stage and version of an existing entry verified after a create-only PUT conflict.
 */
export interface VerifiedCreatedEntry {
  stage: "created" | "published";
  version: number;
}

/**
 * Verifies an existing entry read back after a create-only PUT conflict matches the requested creation.
 *
 * @param existing - Current CMA entry retrieved after an HTTP 409 on the client-chosen entry ID.
 * @param expected - Expected entry ID, content type, localized fields, and publication target.
 * @returns Confirmed stage (`created` or `published`) and version when the entry matches this creation.
 * @throws {@link Error} When identity, content type, fields, archive status, version, or publication state indicate a collision or external change.
 */
export const verifyExistingCreatedEntry = (
  existing: RawEntry,
  expected: {
    contentTypeId: string;
    entryId: string;
    fields: LocalizedFields;
    publicationTarget: "draft" | "published";
  }
): VerifiedCreatedEntry => {
  const version = existing.sys?.version;
  if (
    existing.sys?.id !== expected.entryId ||
    !Number.isSafeInteger(version) ||
    !version ||
    version < 1 ||
    existing.sys.archivedVersion !== undefined
  ) {
    throw new Error(
      `Invalid or archived creation resource ${expected.entryId}.`
    );
  }
  if (
    existing.sys.contentType?.sys.id !== expected.contentTypeId ||
    !isDeepStrictEqual(existing.fields, expected.fields)
  ) {
    throw new Error(
      `Entry ${expected.entryId} no longer matches the requested creation.`
    );
  }
  if (version === 1 && !isLive(existing.sys)) {
    return { stage: "created", version: 1 };
  }
  if (
    expected.publicationTarget === "published" &&
    version === 2 &&
    isLive(existing.sys) &&
    existing.sys.publishedVersion === 1
  ) {
    return { stage: "published", version: 2 };
  }
  if (isLive(existing.sys)) {
    throw new Error(`${expected.entryId} has an unexpected publication state.`);
  }
  throw new Error(
    `${expected.entryId} changed outside this creation. Read it in Contentful before recovery; no newer version will be blindly published.`
  );
};

const createdVersion = (created: RawEntry, contentTypeId: string): number => {
  const { version } = created.sys;
  if (
    !(Number.isSafeInteger(version) && version) ||
    version < 1 ||
    version >= Number.MAX_SAFE_INTEGER ||
    created.sys.contentType?.sys.id !== contentTypeId
  ) {
    throw new Error(
      "Creation returned no valid version or matching content type to publish."
    );
  }
  return version;
};

const toError = (message: string, cause?: Error): Error =>
  new Error(
    `Creation failed or could not be confirmed. Query for the entry before retrying; this call will not retry automatically. ${message}`,
    cause ? { cause } : undefined
  );

const createOrRecoverEntry = async (
  path: string,
  contentTypeId: string,
  fields: LocalizedFields,
  entryId: string,
  signal?: AbortSignal
): Promise<{
  created: RawEntry;
  recoveredStage: VerifiedCreatedEntry["stage"] | null;
}> => {
  try {
    const created = await callApi<RawEntry>(path, {}, signal, {
      body: JSON.stringify({ fields }),
      headers: {
        "Content-Type": "application/vnd.contentful.management.v1+json",
        "X-Contentful-Content-Type": contentTypeId,
      },
      method: "PUT",
    });
    return { created, recoveredStage: null };
  } catch (error) {
    if (!(error instanceof ContentfulApiError && error.status === 409)) {
      throw toError(
        error instanceof Error ? error.message : String(error),
        error instanceof Error ? error : undefined
      );
    }
    try {
      const existing = await callApi<RawEntry>(path, {}, signal);
      const verified = verifyExistingCreatedEntry(existing, {
        contentTypeId,
        entryId,
        fields,
        publicationTarget: "published",
      });
      return { created: existing, recoveredStage: verified.stage };
    } catch (recoveryError) {
      throw toError(
        recoveryError instanceof Error
          ? recoveryError.message
          : String(recoveryError),
        recoveryError instanceof Error ? recoveryError : undefined
      );
    }
  }
};

const confirmConcurrentPublication = async (
  path: string,
  contentTypeId: string,
  fields: LocalizedFields,
  entryId: string,
  signal?: AbortSignal
): Promise<number | null> => {
  try {
    const existing = await callApi<RawEntry>(path, {}, signal);
    const verified = verifyExistingCreatedEntry(existing, {
      contentTypeId,
      entryId,
      fields,
      publicationTarget: "published",
    });
    return verified.stage === "published" ? verified.version : null;
  } catch {
    return null;
  }
};

const publishCreatedEntry = async (
  path: string,
  identity: CreatedEntryIdentity,
  fields: LocalizedFields,
  created: RawEntry,
  recoveredStage: VerifiedCreatedEntry["stage"] | null,
  signal?: AbortSignal
): Promise<ContentfulCreationResult> => {
  if (recoveredStage === "published") {
    return {
      ...identity,
      publication: "published" as const,
      version: created.sys.version,
    };
  }
  try {
    signal?.throwIfAborted();
    const version = createdVersion(created, identity.contentTypeId);
    const published = await callApi<RawEntry>(`${path}/published`, {}, signal, {
      headers: { "X-Contentful-Version": String(version) },
      method: "PUT",
    });
    if (
      published.sys.id !== identity.entryId ||
      !isLive(published.sys) ||
      !Number.isSafeInteger(published.sys.version) ||
      (published.sys.version ?? 0) <= version
    ) {
      throw new Error(
        "Contentful did not confirm publication of the created entry."
      );
    }
    return {
      ...identity,
      publication: "published" as const,
      version: published.sys.version,
    };
  } catch (error) {
    if (
      recoveredStage === "created" &&
      error instanceof ContentfulApiError &&
      error.status === 409
    ) {
      const version = await confirmConcurrentPublication(
        path,
        identity.contentTypeId,
        fields,
        identity.entryId,
        signal
      );
      if (version !== null) {
        return { ...identity, publication: "published" as const, version };
      }
    }
    // Creation succeeded. Preserve its ID even if cancellation or an uncertain
    // publication prevents completing the operation; never create a replacement.
    return {
      ...identity,
      error: error instanceof Error ? error.message : String(error),
      publication: "unconfirmed" as const,
      version: created.sys.version ?? null,
    };
  }
};

/**
 * Create one supporting entry at a deterministic client-chosen ID and publish only its verified version.
 *
 * @param input - Creation input with both `assets` and `resumeFrom` set to null.
 * @param signal - Optional cancellation; after creation, interruption retains the returned ID.
 * @param localeContext - Explicit locale selection and per-operation schema cache.
 * @param clientEntryId - Optional replay-stable Contentful entry ID; defaults to a deterministic input hash.
 * @returns The entry identity, `existing` when an earlier identical creation wrote it, and a `published` or `unconfirmed` publication outcome.
 * @throws {@link Error} If validation fails, creation cannot be confirmed, or an existing entry at that ID does not match.
 * @remarks Uses a create-only PUT at a client-chosen ID and treats HTTP 409 as already created only after
 * reading the entry back and verifying its content type, fields, and version. Publication failure is returned
 * rather than thrown once a valid new ID is known. External references must already be live, and their pending
 * changes are not published.
 */
export const createContentfulEntry = async (
  input: ContentfulCreateInput,
  signal?: AbortSignal,
  localeContext?: LocaleContext,
  clientEntryId?: string
): Promise<ContentfulCreationResult> => {
  const parsed = contentfulCreateInputSchema.parse(input);
  if (pageKindInSpace(QUERY_SPACES[parsed.space], parsed.contentTypeId)) {
    throw new Error(
      "Page content type creation requires the saved creation workflow."
    );
  }
  if (parsed.assets !== null || parsed.resumeFrom !== null) {
    throw new Error(
      "Asset-backed creation requires the saved creation workflow."
    );
  }
  if (
    clientEntryId !== undefined &&
    (!clientEntryId ||
      clientEntryId.length > 64 ||
      !CONTENTFUL_ID.test(clientEntryId))
  ) {
    throw new Error("Invalid creation entry ID.");
  }
  const prepared = await prepareCreation(
    parsed,
    signal,
    undefined,
    localeContext
  );
  const targetEntryId = clientEntryId ?? `${creationOperationId(parsed)}-entry`;
  const path = `${prepared.base}/entries/${targetEntryId}`;
  const { created, recoveredStage } = await createOrRecoverEntry(
    path,
    parsed.contentTypeId,
    prepared.fields,
    targetEntryId,
    signal
  );

  const entryId = created?.sys?.id;
  if (
    !entryId ||
    entryId !== targetEntryId ||
    entryId.length > 128 ||
    !CONTENTFUL_ID.test(entryId)
  ) {
    throw new Error(
      "Creation returned no valid entry ID. Query for the entry before retrying; publication was not attempted."
    );
  }
  const identity: CreatedEntryIdentity = {
    contentTypeId: parsed.contentTypeId,
    contentfulUrl: `${APP_HOST}${path}`,
    entryId,
    environmentId: environmentId(),
    outcome: recoveredStage === null ? "created" : "existing",
    spaceId: prepared.spaceId,
  };
  return publishCreatedEntry(
    path,
    identity,
    prepared.fields,
    created,
    recoveredStage,
    signal
  );
};
