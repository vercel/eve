import {
  isConnectionAuthorizationFailedError,
  isConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import { getAuthorizationResults } from "#harness/authorization.js";
import type { ContextReader } from "#context/key.js";
import { createLogger } from "#context/logging.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import { turnSteeredMessage } from "#connections/runtime/identity-hold.js";
import { passesToolFilter } from "#connections/runtime/tool-filter.js";
import { resolveConnectionAuthorization } from "#connections/runtime/resolve-authorization.js";
import {
  createAuthorizationExecution,
  type ScopedAuthorization,
} from "#connections/runtime/scoped-authorization.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import {
  supportsInteractiveAuthorization,
  type ConnectionClient,
  type ConnectionToolMetadata,
  type ConnectionSkillMetadata,
} from "#shared/connection-types.js";
import { toErrorMessage } from "#shared/errors.js";
import { CALL_TOOL_NAME } from "#protocol/catalog-tools.js";

const log = createLogger("framework.catalog-connections");

export interface ConnectionSession {
  readonly auth: ReturnType<typeof createAuthorizationExecution>;
  readonly client: ConnectionClient;
  readonly scoped: ScopedAuthorization | undefined;
}

export async function completeConnectionSignIn(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  ctx?: ContextReader,
): Promise<ConnectionSession> {
  assertPendingSignInInstance(connection, ctx);
  const scoped = await interactiveAuthorization(connection);
  const auth = createAuthorizationExecution();
  if (scoped !== undefined) {
    await auth.complete(scoped, {
      afterComplete: async () => {
        const client = registry.getClient(connection.connectionName);
        await client.invalidateToolMetadata?.();
        await client.close();
      },
    });
  }
  return { auth, client: registry.getClient(connection.connectionName), scoped };
}

export type ConnectionListing =
  | { readonly tools: readonly ConnectionToolMetadata[] }
  | { readonly authorization: ScopedAuthorization; readonly error: unknown }
  | { readonly error?: unknown; readonly failure: string };

export async function listConnectionTools(
  connection: ResolvedConnectionDefinition,
  session: ConnectionSession,
  options?: { readonly refresh?: boolean },
): Promise<ConnectionListing> {
  const name = connection.connectionName;
  try {
    return { tools: await listToolMetadata(connection, session.client, options) };
  } catch (error) {
    if (!isConnectionAuthorizationRequiredError(error)) {
      log.warn("failed to load connection tools", { connection: name, error });
      return {
        ...(isConnectionAuthorizationFailedError(error) && { error }),
        failure: listingFailureMessage(name, error),
      };
    }
    return authorizationRequired(name, session, error);
  }
}

export async function listConnectionSkills(
  connection: ResolvedConnectionDefinition,
  session: ConnectionSession,
): Promise<
  | { readonly skills: readonly ConnectionSkillMetadata[] }
  | Exclude<ConnectionListing, { readonly tools: unknown }>
> {
  const { client } = session;
  if (!connection.skills || !client.listSkills) return { skills: [] };
  try {
    const skills = await withListingDeadline(
      connection.connectionName,
      "skills",
      client.listSkills.bind(client),
      connection.listingTimeoutMs,
    );
    return { skills };
  } catch (error) {
    if (isConnectionAuthorizationRequiredError(error))
      return authorizationRequired(connection.connectionName, session, error);
    const name = connection.connectionName;
    if (error instanceof ListingTimeoutError) return { failure: error.message };
    if (isConnectionAuthorizationFailedError(error)) {
      const failure =
        error.reason === "turn_steered"
          ? turnSteeredMessage(`connection "${name}"`)
          : `Authorization failed while listing skills for "${name}".`;
      return { error, failure };
    }
    log.warn("failed to load connection skills", {
      connection: name,
      category: error instanceof Error ? error.name : "unknown",
    });
    return { failure: `Failed to list skills for "${name}".` };
  }
}

export function authorizationRequired(
  name: string,
  { auth, scoped }: Pick<ConnectionSession, "auth" | "scoped">,
  error: unknown,
): Exclude<ConnectionListing, { readonly tools: unknown }> {
  if (scoped === undefined) {
    return { failure: `"${name}" requires authorization and cannot start interactive sign-in.` };
  }
  if (auth.isJustAuthorized(scoped)) {
    return {
      failure: `Authorization failed for "${name}": the service rejected the token immediately after authorization.`,
    };
  }
  return { authorization: scoped, error };
}

const LISTING_TIMEOUT_MS = 10_000;

export class ListingTimeoutError extends Error {}

export async function withListingDeadline<T>(
  connectionName: string,
  subject: "events" | "tools" | "skills",
  list: () => Promise<T>,
  timeoutMs = LISTING_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new ListingTimeoutError(
          `"${connectionName}" did not list its ${subject} within ${timeoutMs / 1000}s. Try again later.`,
        ),
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([list(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function listToolMetadata(
  connection: Pick<ResolvedConnectionDefinition, "connectionName" | "listingTimeoutMs" | "tools">,
  client: ConnectionClient,
  options?: { readonly refresh?: boolean },
): Promise<readonly ConnectionToolMetadata[]> {
  const tools = await withListingDeadline(
    connection.connectionName,
    "tools",
    () => client.getToolMetadata(options),
    connection.listingTimeoutMs,
  );
  return tools.filter((tool) =>
    passesToolFilter(
      tool.operationId === undefined ? [tool.name] : [tool.name, tool.operationId],
      connection.tools,
    ),
  );
}

export function listingFailureMessage(connectionName: string, error: unknown): string {
  if (error instanceof ListingTimeoutError) return error.message;
  return isConnectionAuthorizationFailedError(error)
    ? `Authorization failed for "${connectionName}": ${error.message}`
    : `Failed to load tools for "${connectionName}": ${toErrorMessage(error)}`;
}

async function interactiveAuthorization(
  connection: ResolvedConnectionDefinition,
): Promise<ScopedAuthorization | undefined> {
  const authorization = await resolveConnectionAuthorization(connection);
  if (authorization === undefined || !supportsInteractiveAuthorization(authorization)) {
    return undefined;
  }
  return {
    scope: connection.connectionName,
    instanceId: connection.instanceId,
    connection: { url: connection.url ?? "" },
    authorization,
  };
}

function assertPendingSignInInstance(
  connection: ResolvedConnectionDefinition,
  ctx: ContextReader | undefined,
): void {
  for (const result of getAuthorizationResults(ctx)) {
    if (result.name !== connection.connectionName || result.instanceId === undefined) continue;
    if (result.instanceId === connection.instanceId) continue;
    throw new Error(
      `Authorization for "${result.name}" cannot complete because its resolved connection changed while sign-in was pending. Sign in again with ${CALL_TOOL_NAME}({ name: "${result.name}", input: {} }).`,
    );
  }
}
