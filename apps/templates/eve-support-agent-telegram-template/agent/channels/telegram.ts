import { connectTelegramCredentials } from "@vercel/connect/eve";
import { defaultTelegramAuth, telegramChannel } from "eve/channels/telegram";

// TELEGRAM_CONNECTOR is provisioned by the "Deploy with Vercel" button. To set it
// up yourself, run `pnpm dlx eve add channel/telegram` or create a connector with
// `vercel connect create telegram --triggers` and put its UID in TELEGRAM_CONNECTOR.
export default telegramChannel({
  credentials: connectTelegramCredentials(
    process.env.TELEGRAM_CONNECTOR ?? "telegram/eve-support-agent",
  ),
  onMessage(_ctx, message) {
    if (message.chat.type !== "private") return null;
    return { auth: defaultTelegramAuth(message) };
  },
});
