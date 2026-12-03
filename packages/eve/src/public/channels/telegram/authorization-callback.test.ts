import { expect, it, vi } from "vitest";

import type { Session } from "#channel/session.js";
import type { SignIn } from "#channel/sign-in.js";
import { renderTelegramAuthorizationStatus } from "#public/channels/telegram/authorization.js";
import { dispatchTelegramAuthorizationCallback } from "#public/channels/telegram/authorization-callback.js";

const pending = vi.hoisted(() => ({ signIns: [] as SignIn[] }));

vi.mock("#channel/pending-authorization.js", () => ({
  findPendingAuthorization: async (_session: unknown, matches: (signIn: SignIn) => boolean) =>
    pending.signIns.findLast(matches),
}));

it("reveals only the sign-in on the pressed card to its requester in a shared chat", async () => {
  const alice: SignIn = {
    displayName: "Linear",
    interactionId: "alice-attempt",
    name: "linear",
    principalId: "telegram:-123:42",
    url: "https://linear.example/alice",
  };
  const bob: SignIn = {
    ...alice,
    interactionId: "bob-attempt",
    principalId: "telegram:-123:43",
    url: "https://linear.example/bob",
  };
  pending.signIns = [alice, bob];
  const status = renderTelegramAuthorizationStatus(alice, "-123");
  const buttons = status.reply_markup?.inline_keyboard as [[{ callback_data: string }]];
  const [[button]] = buttons;
  const postEphemeral = vi.fn();
  const answerCallbackQuery = vi.fn();
  const press = (userId: string) =>
    dispatchTelegramAuthorizationCallback({
      continuationToken: "-123::",
      query: {
        data: button.callback_data,
        from: { id: userId, isBot: false },
        id: "press",
        message: { chat: { id: "-123", type: "supergroup" }, messageId: "10" },
        raw: {},
      },
      resolveSession: async () => ({}) as Session,
      telegram: { postEphemeral, answerCallbackQuery },
    });

  await press("42");
  expect(postEphemeral).toHaveBeenCalledWith(
    "42",
    expect.objectContaining({
      reply_markup: { inline_keyboard: [[{ text: "Sign in with Linear", url: alice.url }]] },
    }),
    { callbackQueryId: "press" },
  );
  await press("43");
  pending.signIns = [bob];
  await press("42");
  expect(postEphemeral).toHaveBeenCalledTimes(1);
});
