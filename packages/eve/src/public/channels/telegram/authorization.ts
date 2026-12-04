import { createHash } from "node:crypto";

import type { SignIn } from "#channel/sign-in.js";

export const TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX = "eve_auth:";

export function renderTelegramAuthorizationPrompt(
  signIn: Pick<SignIn, "displayName" | "instructions" | "url" | "userCode">,
): { readonly reply_markup?: Readonly<Record<string, unknown>>; readonly text: string } {
  const { displayName, url } = signIn;
  return {
    reply_markup:
      url === undefined
        ? undefined
        : { inline_keyboard: [[{ text: `Sign in with ${displayName}`, url }]] },
    text: [
      `Authorization required for ${displayName}.`,
      signIn.instructions,
      signIn.userCode === undefined ? undefined : `Code: ${signIn.userCode}`,
    ]
      .filter((part): part is string => part !== undefined && part.length > 0)
      .join("\n\n"),
  };
}

export function renderTelegramAuthorizationStatus(
  signIn: SignIn,
  chatId: string,
  usersByPrincipal: Readonly<Record<string, string>> | undefined,
): { readonly reply_markup?: Readonly<Record<string, unknown>>; readonly text: string } {
  const requesterUserId =
    (signIn.principalId === undefined ? undefined : usersByPrincipal?.[signIn.principalId]) ??
    telegramAuthorizationRequester(signIn, chatId);
  const callbackData =
    requesterUserId !== undefined
      ? `${TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX}${requesterUserId}:${telegramAuthorizationAttempt(signIn, requesterUserId)}`
      : undefined;
  return {
    reply_markup:
      callbackData === undefined
        ? undefined
        : { inline_keyboard: [[{ callback_data: callbackData, text: "Authorize" }]] },
    text: `Authorization required for ${signIn.displayName}. The requester must sign in to resume.`,
  };
}

export function telegramAuthorizationRequester(signIn: SignIn, chatId: string): string | undefined {
  const prefix = `telegram:${chatId}:`;
  if (!signIn.principalId?.startsWith(prefix)) return undefined;
  const userId = signIn.principalId.slice(prefix.length);
  return /^\d+$/u.test(userId) ? userId : undefined;
}

export function telegramAuthorizationAttempt(signIn: SignIn, requesterUserId: string): string {
  return createHash("sha256")
    .update(
      JSON.stringify([signIn.name, signIn.interactionId, signIn.principalId, requesterUserId]),
    )
    .digest("base64url")
    .slice(0, 32);
}
