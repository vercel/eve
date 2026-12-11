import { connectTelegramCredentials } from "@vercel/connect/eve";
import { telegramChannel } from "eve/channels/telegram";

// TELEGRAM_CONNECTOR is provisioned by the "Deploy with Vercel" button. To set it
// up yourself, run `pnpm dlx eve add channel/telegram` or create a connector with
// `vercel connect create telegram --triggers` and put its UID in TELEGRAM_CONNECTOR.
export default telegramChannel({
  botUsername: process.env.TELEGRAM_BOT_USERNAME || undefined,
  credentials: connectTelegramCredentials(
    process.env.TELEGRAM_CONNECTOR ?? "telegram/eve-support-agent",
  ),
});
