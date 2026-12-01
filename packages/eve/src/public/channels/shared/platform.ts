import type { Interaction } from "#channel/interaction-prompts.js";
import { renderTextInteraction } from "#channel/resolve-text.js";
import { postedIn, signInChallengeText, type SignInSurface } from "#channel/sign-in.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { ChannelEventContext, ChannelEventOf } from "#public/definitions/channel.js";

export type StandardEventType =
  | "turn.started"
  | "call.requested"
  | "call.progress"
  | "call.settled"
  | "content.completed"
  | "content.delta"
  | "interaction.opened"
  | "interaction.settled"
  | "response.admitted"
  | "turn.settled"
  | "session.ended"
  | "delivery.settled";

export type StandardChannelEventHandler<TEvent extends SessionEvent["type"], TContext> = (
  event: ChannelEventOf<TEvent>,
  ctx: ChannelEventContext<TContext>,
) => void | Promise<void>;

export type StandardChannelEvents<
  TContext,
  TEvents extends SessionEvent["type"] = StandardEventType,
> = {
  readonly [K in TEvents]?: StandardChannelEventHandler<K, TContext>;
};

export function buildSessionAuth(input: {
  readonly issuer: string;
  readonly authenticator: string;
  readonly principalId: string;
  readonly principalType?: SessionAuthContext["principalType"];
  readonly attributes?: Readonly<Record<string, string | undefined>>;
}): SessionAuthContext {
  const attributes: Record<string, string> = {};
  if (input.attributes) {
    for (const [key, value] of Object.entries(input.attributes)) {
      if (value !== undefined) attributes[key] = value;
    }
  }
  return {
    attributes,
    authenticator: input.authenticator,
    issuer: input.issuer,
    principalId: input.principalId,
    principalType: input.principalType ?? "user",
  };
}

export function simpleSignInSurface<TState extends object>(
  send: (text: string) => Promise<unknown>,
  state: TState,
  key: keyof TState,
  isPrivate = true,
): SignInSurface {
  const post = async (text: string) => {
    await send(text);
    return undefined;
  };
  return {
    private: isPrivate,
    postChallenge: (signIn) => post(signInChallengeText(signIn)),
    post,
    posted: postedIn(state, key as never),
  };
}

export async function postTextPrompt(
  post: (text: string) => Promise<unknown>,
  request: Interaction,
): Promise<void> {
  const body = renderTextInteraction(request.request);
  if ((request.request.options ?? []).length === 0) {
    await post(body);
    return;
  }
  const instruction =
    request.request.allowFreeform === true
      ? "Reply with a number, or with your own answer."
      : "Reply with a number to choose.";
  await post(`${body}\n\n${instruction}`);
}

export function buildContextBlock(
  tag: string,
  entries: ReadonlyArray<readonly [string, string | number | boolean | null | undefined]>,
): string {
  const lines = [`<${tag}>`];
  for (const [key, value] of entries) {
    if (value !== undefined && value !== null && value !== "") {
      lines.push(`${key}: ${String(value)}`);
    }
  }
  lines.push(`</${tag}>`);
  return lines.join("\n");
}

export function recordPrincipalName(
  map: Record<string, string> | undefined,
  principal: string | undefined,
  name: string | undefined,
): Record<string, string> | undefined {
  if (!principal || !name) return map;
  return { ...map, [principal]: name };
}

export function mergeEventHandlers<T extends object>(defaults: T, overrides?: Partial<T>): T {
  if (!overrides) return { ...defaults };
  const merged = { ...defaults };
  for (const key of Object.keys(overrides) as Array<keyof T>) {
    const value = overrides[key];
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}
