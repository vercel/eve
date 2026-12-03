import type { ChannelResolveSession } from "#channel/channel-operations.js";
import { findPendingAuthorization } from "#channel/pending-authorization.js";
import { createLogger } from "#internal/logging.js";
import {
  TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX,
  renderTelegramAuthorizationPrompt,
  telegramAuthorizationAttempt,
  telegramAuthorizationRequester,
} from "#public/channels/telegram/authorization.js";
import type { TelegramCallbackQuery } from "#public/channels/telegram/inbound.js";
import type { TelegramHandle } from "#public/channels/telegram/telegramChannel.js";

const log = createLogger("telegram.authorization-callback");

export async function dispatchTelegramAuthorizationCallback(input: {
  readonly continuationToken: string;
  readonly query: TelegramCallbackQuery;
  readonly resolveSession: ChannelResolveSession;
  readonly telegram: Pick<TelegramHandle, "answerCallbackQuery" | "postEphemeral">;
}): Promise<void> {
  const [expectedUserId, attempt] =
    input.query.data?.slice(TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX.length).split(":") ?? [];
  const message = input.query.message;
  if (!message) return;
  const deny = () =>
    input.telegram.answerCallbackQuery({
      callbackQueryId: input.query.id,
      showAlert: true,
      text: "Only the requester can authorize this connection.",
    });

  try {
    if (expectedUserId !== input.query.from.id) {
      await deny();
      return;
    }
    const session =
      attempt === undefined ? undefined : await input.resolveSession(input.continuationToken);
    const authorization =
      session &&
      (await findPendingAuthorization(
        session,
        (signIn) =>
          signIn.responseId === undefined && telegramAuthorizationAttempt(signIn) === attempt,
      ));
    if (authorization === undefined) {
      await input.telegram.answerCallbackQuery({
        callbackQueryId: input.query.id,
        showAlert: true,
        text: "This authorization request is no longer active.",
      });
      return;
    }

    if (telegramAuthorizationRequester(authorization, message.chat.id) !== input.query.from.id) {
      await deny();
      return;
    }

    await input.telegram.postEphemeral(
      input.query.from.id,
      renderTelegramAuthorizationPrompt(authorization),
      { callbackQueryId: input.query.id },
    );
    await input.telegram.answerCallbackQuery({
      callbackQueryId: input.query.id,
      text: "Sign-in prompt sent privately.",
    });
  } catch (error) {
    log.error("Telegram authorization callback delivery failed", { error });
  }
}
