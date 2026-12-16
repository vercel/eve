import { z } from "#compiled/zod/index.js";

const GetMeSchema = z.object({
  ok: z.literal(true),
  result: z.object({ is_bot: z.literal(true), username: z.string().min(1) }),
});

interface TelegramManagementDeps {
  fetch: typeof fetch;
}

const defaultDeps: TelegramManagementDeps = { fetch };

const TELEGRAM_HTTP_TIMEOUT_MS = 15_000;

function withRequestTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(TELEGRAM_HTTP_TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

export async function fetchTelegramBotUsername(
  botToken: string,
  signal?: AbortSignal,
  deps: TelegramManagementDeps = defaultDeps,
): Promise<string> {
  const response = await deps.fetch(`https://api.telegram.org/bot${botToken}/getMe`, {
    headers: { accept: "application/json" },
    signal: withRequestTimeout(signal),
  });
  if (!response.ok) {
    throw new Error(
      `Telegram rejected the bot token (${response.status}). Copy the token from @BotFather and try again.`,
    );
  }
  const result = GetMeSchema.safeParse(await response.json());
  if (!result.success) throw new Error("Telegram returned invalid bot data.");
  return result.data.result.username;
}
