import type { SlackApiResponse } from "#public/channels/slack/api.js";
import { createSlackLookupCache } from "#public/channels/slack/lookup-cache.js";
import { readSlackSpaceType } from "#public/channels/slack/space.js";
import type {
  ConversationSpaceType,
  ConversationSpaceVisibility,
} from "#shared/conversation-context.js";
import { isObject } from "#shared/guards.js";

type SlackConversationPrivacy = "private" | "public" | "unknown";

export interface SlackConversationKind {
  readonly isPrivate: boolean;
  readonly spaceType?: ConversationSpaceType;
  readonly visibility?: ConversationSpaceVisibility;
}

export type SlackConversationKindReader = (input: {
  readonly channelId: string;
  readonly raw: Readonly<Record<string, unknown>> | undefined;
  readonly request: (operation: string, body: unknown) => Promise<SlackApiResponse>;
  readonly teamId?: string;
}) => Promise<SlackConversationKind>;

export function readSlackConversationPrivacy(
  raw: Readonly<Record<string, unknown>> | undefined,
): SlackConversationPrivacy {
  const ct = raw?.channel_type;
  if (ct === "im" || ct === "mpim" || ct === "group") return "private";
  return ct === "channel" ? "public" : "unknown";
}

function fromEvent(
  raw: Readonly<Record<string, unknown>> | undefined,
): SlackConversationKind | undefined {
  const privacy = readSlackConversationPrivacy(raw);
  if (privacy === "unknown") return undefined;
  const spaceType = readSlackSpaceType(raw);
  return { isPrivate: privacy === "private", ...(spaceType && { spaceType }), visibility: privacy };
}

async function fetchKind(
  channelId: string,
  request: (operation: string, body: unknown) => Promise<SlackApiResponse>,
): Promise<SlackConversationKind> {
  try {
    const res = await request("conversations.info", { channel: channelId });
    const ch = res.ok === true && isObject(res.channel) ? res.channel : undefined;
    const privacy: SlackConversationPrivacy = !ch
      ? "unknown"
      : ch.is_im === true || ch.is_mpim === true || ch.is_private === true
        ? "private"
        : ch.is_private === false
          ? "public"
          : "unknown";
    const spaceType: ConversationSpaceType | undefined = !ch
      ? undefined
      : ch.is_im === true
        ? "direct"
        : ch.is_mpim === true ||
            ch.is_channel === true ||
            ch.is_group === true ||
            typeof ch.is_private === "boolean"
          ? "shared"
          : undefined;
    return {
      isPrivate: privacy !== "public",
      ...(spaceType && { spaceType }),
      ...(privacy !== "unknown" && { visibility: privacy }),
    };
  } catch {
    return { isPrivate: true };
  }
}

export function createSlackConversationKindReader(now?: () => number): SlackConversationKindReader {
  const cache = createSlackLookupCache<SlackConversationKind>({
    failedTtlMs: 60_000,
    now,
    ttlMs: 5 * 60 * 1000,
  });
  return (input) => {
    const known = fromEvent(input.raw);
    if (known) return Promise.resolve(known);
    return cache.getOrLoad(`${input.teamId ?? ""}:${input.channelId}`, async () => {
      const value = await fetchKind(input.channelId, input.request);
      return { failed: value.visibility === undefined, value };
    });
  };
}

export async function readSlackConversationKind(input: {
  readonly channelId: string;
  readonly raw: Readonly<Record<string, unknown>> | undefined;
  readonly request: (operation: string, body: unknown) => Promise<SlackApiResponse>;
}): Promise<SlackConversationKind> {
  return fromEvent(input.raw) ?? (await fetchKind(input.channelId, input.request));
}

export async function isPrivateSlackConversation(
  input: Parameters<typeof readSlackConversationKind>[0],
): Promise<boolean> {
  return (await readSlackConversationKind(input)).isPrivate;
}
