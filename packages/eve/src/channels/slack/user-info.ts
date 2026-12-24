import { createLogger, logError } from "#context/logging.js";
import type { SlackRequest } from "#channels/slack/code-channel.js";
import type { SlackMessage } from "#channels/slack/inbound.js";
import { createSlackLookupCache } from "#channels/slack/lookup-cache.js";

const log = createLogger("slack.user-info");

/** Slack profile fields `messageContext.users` adds to a message's sender. */
export interface SlackUserInfo {
  /** Rendered as the sender's `display_name`. Kept unless `messageContext.users.name` is `false`. */
  readonly displayName?: string;
  /** Rendered as the sender's `real_name`, and set as `message.author.fullName`. Kept unless `name` is `false`. */
  readonly realName?: string;
  /** Rendered as the sender's `email`. Kept only with `messageContext.users.email`. */
  readonly email?: string;
}

/** The `messageContext.users` option of `slackChannel()`. */
export type SlackUsersOption =
  | boolean
  | {
      /**
       * Adds each sender's display and real names. Defaults to `true`; set
       * `false` with `email: true` to add emails only.
       */
      readonly name?: boolean;
      /** Adds each sender's email. Needs the `users:read.email` scope. */
      readonly email?: boolean;
      /**
       * Resolves one user, for example from your own cache. `next()` is eve's
       * uncached `users.info` call and throws when Slack rejects it. Return
       * `undefined` to leave the user's profile fields out.
       */
      readonly resolve?: (
        user: {
          /** Receiving Slack app id (`api_app_id`), when known. */
          readonly appId?: string;
          readonly userId: string;
          /**
           * Workspace whose app installation received the message, falling
           * back to the message's team: `message.installationTeamId ??
           * message.teamId`. Slack user ids are scoped to it, so key caches on
           * it rather than on `message.teamId`.
           */
          readonly teamId: string | undefined;
        },
        next: () => Promise<SlackUserInfo>,
      ) => Promise<SlackUserInfo | undefined>;
    };

export type SlackUserResolver = (input: {
  readonly appId?: string;
  readonly userId: string;
  readonly teamId: string | undefined;
  readonly request: SlackRequest;
}) => Promise<SlackUserInfo | undefined>;

const PROFILE_TTL_MS = 60 * 60 * 1000;
const FAILED_LOOKUP_TTL_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 2000;
const MAX_LOOKUPS_PER_MESSAGE = 20;

export function createSlackUserResolver(
  option: SlackUsersOption | undefined,
  now?: () => number,
): SlackUserResolver | undefined {
  if (option === undefined || option === false) return undefined;
  const includeName = option === true || option.name !== false;
  const includeEmail = option !== true && option.email === true;
  if (!includeName && !includeEmail) return undefined;
  const authored = option === true ? undefined : option.resolve;
  const cache = createSlackLookupCache<SlackUserInfo | undefined>({
    failedTtlMs: FAILED_LOOKUP_TTL_MS,
    now,
    ttlMs: PROFILE_TTL_MS,
  });

  const cached: SlackUserResolver = ({ appId, userId, teamId, request }) => {
    const key = `${appId ?? ""}:${teamId ?? ""}:${userId}`;
    return cache.getOrLoad(key, async () => {
      try {
        return { value: await fetchSlackUserInfo(userId, request) };
      } catch (error) {
        logError(log, "Slack user lookup failed; omitting it", error, { userId });
        return { failed: true, value: undefined };
      }
    });
  };

  const lookup: SlackUserResolver =
    authored === undefined
      ? cached
      : ({ appId, userId, teamId, request }) =>
          authored({ ...(appId !== undefined && { appId }), userId, teamId }, () =>
            fetchSlackUserInfo(userId, request),
          );

  return async (input) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const profile = await Promise.race([
        lookup(input),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            log.warn("Slack user lookup timed out; omitting it", { userId: input.userId });
            resolve(undefined);
          }, LOOKUP_TIMEOUT_MS);
        }),
      ]);
      if (profile === undefined) return undefined;
      const { displayName, realName, email } = profile;
      return {
        ...(includeName && displayName && { displayName }),
        ...(includeName && realName && { realName }),
        ...(includeEmail && email && { email }),
      };
    } catch (error) {
      logError(log, "Slack user lookup threw; omitting it", error, { userId: input.userId });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
}

export async function resolveSlackUsers(
  resolver: SlackUserResolver,
  input: {
    readonly appId?: string;
    readonly userIds: readonly string[];
    readonly teamId: string | undefined;
    readonly request: SlackRequest;
  },
): Promise<ReadonlyMap<string, SlackUserInfo>> {
  const userIds = [...new Set(input.userIds)].slice(0, MAX_LOOKUPS_PER_MESSAGE);
  const entries = await Promise.all(
    userIds.map(async (userId) => {
      const profile = await resolver({
        ...(input.appId !== undefined && { appId: input.appId }),
        userId,
        teamId: input.teamId,
        request: input.request,
      });
      return profile === undefined ? [] : [[userId, profile] as const];
    }),
  );
  return new Map(entries.flat());
}

export async function withSlackUserInfo(
  message: SlackMessage,
  resolver: SlackUserResolver,
  input: {
    readonly appId?: string;
    readonly teamId: string | undefined;
    readonly request: SlackRequest;
  },
): Promise<SlackMessage> {
  const author = message.author;
  if (author === undefined || author.isBot) return message;
  const info = await resolver({ userId: author.userId, ...input });
  if (info === undefined) return message;
  return {
    ...message,
    author: {
      ...author,
      fullName: info.realName ?? author.fullName,
      ...(info.displayName && { displayName: info.displayName }),
      ...(info.email && { email: info.email }),
    },
  };
}

async function fetchSlackUserInfo(userId: string, request: SlackRequest): Promise<SlackUserInfo> {
  const response = await request("users.info", { user: userId });
  if (response.ok !== true) {
    const error = typeof response.error === "string" ? response.error : "unknown_error";
    throw new Error(
      error === "missing_scope"
        ? "Slack users.info failed with missing_scope: add the users:read scope (and users:read.email for emails), then reinstall the Slack app."
        : `Slack users.info failed with ${error}.`,
    );
  }
  return userInfoFromSlack(response.user);
}

function userInfoFromSlack(user: unknown): SlackUserInfo {
  if (typeof user !== "object" || user === null) return {};
  const record = user as Record<string, unknown>;
  const profile =
    typeof record.profile === "object" && record.profile !== null
      ? (record.profile as Record<string, unknown>)
      : {};
  const displayName = nonEmpty(profile.display_name);
  const realName = nonEmpty(profile.real_name) ?? nonEmpty(record.real_name);
  const email = nonEmpty(profile.email);
  return {
    ...(displayName && { displayName }),
    ...(realName && { realName }),
    ...(email && { email }),
  };
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
