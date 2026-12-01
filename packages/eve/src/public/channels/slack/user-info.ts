import { createLogger, logError } from "#internal/logging.js";
import { asRecord } from "#public/channels/shared/json.js";
import type { SlackRequest } from "#public/channels/slack/code-channel.js";
import type { SlackMessage } from "#public/channels/slack/inbound.js";
import { createSlackLookupCache } from "#public/channels/slack/lookup-cache.js";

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
      /** Adds each sender's display and real names. Defaults to `true`; set `false` with `email: true` to add emails only. */
      readonly name?: boolean;
      /** Adds each sender's email. Needs the `users:read.email` scope. */
      readonly email?: boolean;
      /** Resolves one user, for example from your own cache. `next()` is eve's uncached `users.info` call and throws when Slack rejects it. Return `undefined` to leave the user's profile fields out. */
      readonly resolve?: (
        user: {
          readonly userId: string;
          /** Workspace whose app installation received the message, falling back to the message's team: `message.installationTeamId ?? message.teamId`. Slack user ids are scoped to it, so key caches on it rather than on `message.teamId`. */
          readonly teamId: string | undefined;
        },
        next: () => Promise<SlackUserInfo>,
      ) => Promise<SlackUserInfo | undefined>;
    };

export type SlackUserResolver = (input: {
  readonly request: SlackRequest;
  readonly teamId: string | undefined;
  readonly userId: string;
}) => Promise<SlackUserInfo | undefined>;

export function createSlackUserResolver(
  option: SlackUsersOption | undefined,
  now?: () => number,
): SlackUserResolver | undefined {
  if (!option) return undefined;
  const includeName = option === true || option.name !== false;
  const includeEmail = option !== true && option.email === true;
  if (!includeName && !includeEmail) return undefined;
  const authored = option === true ? undefined : option.resolve;
  const cache = createSlackLookupCache<SlackUserInfo | undefined>({
    failedTtlMs: 60_000,
    now,
    ttlMs: 60 * 60 * 1000,
  });

  const lookup: SlackUserResolver = authored
    ? ({ request, teamId, userId }) =>
        authored({ teamId, userId }, () => fetchSlackUserInfo(userId, request))
    : ({ request, teamId, userId }) =>
        cache.getOrLoad(`${teamId ?? ""}:${userId}`, async () => {
          try {
            return { value: await fetchSlackUserInfo(userId, request) };
          } catch (error) {
            logError(log, "Slack user lookup failed; omitting it", error, { userId });
            return { failed: true, value: undefined };
          }
        });

  return async (input) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const profile = await Promise.race([
        lookup(input),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            log.warn("Slack user lookup timed out; omitting it", { userId: input.userId });
            resolve(undefined);
          }, 2000);
        }),
      ]);
      if (!profile) return undefined;
      return {
        ...(includeName && profile.displayName && { displayName: profile.displayName }),
        ...(includeName && profile.realName && { realName: profile.realName }),
        ...(includeEmail && profile.email && { email: profile.email }),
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
    readonly request: SlackRequest;
    readonly teamId: string | undefined;
    readonly userIds: readonly string[];
  },
): Promise<ReadonlyMap<string, SlackUserInfo>> {
  const entries = await Promise.all(
    [...new Set(input.userIds)].slice(0, 20).map(async (userId) => {
      const profile = await resolver({ request: input.request, teamId: input.teamId, userId });
      return profile ? [[userId, profile] as const] : [];
    }),
  );
  return new Map(entries.flat());
}

export async function withSlackUserInfo(
  message: SlackMessage,
  resolver: SlackUserResolver,
  input: { readonly request: SlackRequest; readonly teamId: string | undefined },
): Promise<SlackMessage> {
  const author = message.author;
  if (!author || author.isBot) return message;
  const info = await resolver({ userId: author.userId, ...input });
  if (!info) return message;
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
  const res = await request("users.info", { user: userId });
  if (res.ok !== true) {
    const err = typeof res.error === "string" ? res.error : "unknown_error";
    throw new Error(
      err === "missing_scope"
        ? "Slack users.info failed with missing_scope: add the users:read scope (and users:read.email for emails), then reinstall the Slack app."
        : `Slack users.info failed with ${err}.`,
    );
  }
  const rec = asRecord(res.user);
  const profile = asRecord(rec?.profile);
  const trim = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const displayName = trim(profile?.display_name);
  const realName = trim(profile?.real_name) ?? trim(rec?.real_name);
  const email = trim(profile?.email);
  return {
    ...(displayName && { displayName }),
    ...(realName && { realName }),
    ...(email && { email }),
  };
}
