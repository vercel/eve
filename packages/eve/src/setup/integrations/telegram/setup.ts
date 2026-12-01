import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { appendEnv } from "#setup/append-env.js";
import { confirm } from "#setup/ask.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { pathExists, WriteFileExistsError, writeTextFile } from "#setup/scaffold/files.js";

import {
  provisionChannelConnector,
  type ChannelConnectorInput,
  type ChannelConnectorSpec,
} from "../shared/connect.js";
import {
  askConnectorSlug,
  askCredentialMode,
  askSecret,
  parseEnvValue,
  readEnvFile,
  renderConnectChannel,
  requireVercelConnect,
} from "../shared/recipe.js";
import {
  defineSetupIntegration,
  type SetupApplyContext,
  type SetupPrepareContext,
} from "../types.js";
import { fetchTelegramBotUsername } from "./management.js";

export interface TelegramConnectorInput extends ChannelConnectorInput {
  botToken: string;
}

const TELEGRAM_CONNECTOR: ChannelConnectorSpec<TelegramConnectorInput> = {
  label: "Telegram",
  service: "telegram",
  connectionMethod: "api-key",
  stdin: (input) => JSON.stringify({ values: [{ value: input.botToken }] }),
  triggerPath: "/eve/v1/telegram",
  createPhase: "Creating Telegram connector...",
  attachPhase: "Routing Telegram updates to eve...",
};

export async function provisionTelegramConnector(input: TelegramConnectorInput) {
  return await provisionChannelConnector(TELEGRAM_CONNECTOR, input);
}

export interface TelegramSetupDeps {
  fetchBotUsername: typeof fetchTelegramBotUsername;
  pathExists: typeof pathExists;
  readEnvFile: (path: string) => Promise<string | undefined>;
}

const defaultDeps: TelegramSetupDeps = {
  fetchBotUsername: fetchTelegramBotUsername,
  pathExists,
  readEnvFile,
};

const CHANNEL_FILE = "agent/channels/telegram.ts";

type TelegramSetupPlan =
  | {
      credentials: "connect";
      botToken: string;
      botUsername: string;
      connectorSlug: string;
      project: VercelProjectReference;
    }
  | { credentials: "portable"; botToken: string; botUsername: string; replaceBotToken: boolean };

async function askBotToken(context: SetupPrepareContext, deps: TelegramSetupDeps) {
  const botToken = await askSecret(context, {
    key: "telegram-bot-token",
    message: "Telegram bot token",
    environment: "TELEGRAM_BOT_TOKEN",
    introduction:
      "Open @BotFather in Telegram and send /newbot, then copy the token BotFather replies with.\nBotFather: https://t.me/BotFather\nFor an existing bot, send /token to BotFather instead.",
  });
  return { botToken, botUsername: await deps.fetchBotUsername(botToken, context.signal) };
}

export async function prepareTelegramSetup(
  context: SetupPrepareContext,
  deps: TelegramSetupDeps = defaultDeps,
): Promise<TelegramSetupPlan> {
  const channelPath = join(context.appRoot, CHANNEL_FILE);
  if (!context.force && (await deps.pathExists(channelPath)))
    throw new WriteFileExistsError(channelPath);
  const credentials = await askCredentialMode(context, {
    key: "telegram-credentials",
    integration: "Telegram",
    connectHint: "Connect stores the token and registers the webhook",
    portableHint: "Register the webhook with Telegram yourself",
  });
  if (credentials === "connect") {
    requireVercelConnect(context, "Telegram");
    const project = await context.resolveVercelProject("Telegram");
    const connectorSlug = await askConnectorSlug(context, {
      key: "telegram-connector-name",
      message: "Name your Telegram connector",
      required: true,
    });
    return { credentials, ...(await askBotToken(context, deps)), connectorSlug, project };
  }
  const bot = await askBotToken(context, deps);
  const existing = parseEnvValue(
    await deps.readEnvFile(join(context.projectRoot, ".env.local")),
    "TELEGRAM_BOT_TOKEN",
  );
  const replaceBotToken = existing !== undefined && existing !== bot.botToken;
  if (replaceBotToken && !context.force) {
    const replace = await context.asker.ask(
      confirm({
        key: "telegram-replace-bot-token",
        message: `.env.local already has a different TELEGRAM_BOT_TOKEN. Replace it with @${bot.botUsername}'s token?`,
        recommended: false,
        required: true,
      }),
    );
    if (!replace) {
      throw new Error(
        "Telegram setup stopped: .env.local keeps its existing TELEGRAM_BOT_TOKEN, which belongs to a different bot. Remove it or rerun setup with that bot's token.",
      );
    }
  }
  return { credentials, ...bot, replaceBotToken };
}

async function applyTelegramSetup(plan: TelegramSetupPlan, context: SetupApplyContext) {
  const path = join(context.appRoot, CHANNEL_FILE);
  if (plan.credentials === "connect") {
    const connector = await provisionTelegramConnector({
      botToken: plan.botToken,
      log: context.presenter.log,
      project: plan.project,
      projectRoot: context.projectRoot,
      slug: plan.connectorSlug,
      signal: context.signal,
    });
    await writeTextFile(
      path,
      renderConnectChannel({
        channelName: "telegramChannel",
        channelModule: "telegram",
        credentialsFn: "connectTelegramCredentials",
        uid: connector.uid,
        extraFields: [`  botUsername: ${JSON.stringify(plan.botUsername)},`],
      }),
      { force: context.force },
    );
  } else {
    const envPath = join(context.projectRoot, ".env.local");
    await appendEnv(
      envPath,
      { TELEGRAM_BOT_TOKEN: plan.botToken },
      { force: plan.replaceBotToken },
    );
    await appendEnv(envPath, { TELEGRAM_WEBHOOK_SECRET_TOKEN: randomBytes(32).toString("hex") });
    await writeTextFile(
      path,
      `import { telegramChannel } from "eve/channels/telegram";\n\nexport default telegramChannel({\n  botUsername: ${JSON.stringify(plan.botUsername)},\n});\n`,
      { force: context.force },
    );
    context.presenter.nextSteps([
      "Deploy the agent with TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET_TOKEN from .env.local, then call Telegram's setWebhook with https://<your-host>/eve/v1/telegram and that secret_token.",
    ]);
  }
  context.presenter.log.success("Scaffolded channel: telegram");
  return {
    facts: [
      { label: "Telegram bot", value: `https://t.me/${plan.botUsername}`, kind: "url" as const },
    ],
    deploymentRequired: true as const,
  };
}

export const TELEGRAM_SETUP = defineSetupIntegration({
  kind: "telegram",
  label: "Telegram",
  hint: "Telegram bot for 1:1 and group chats",
  prepare: prepareTelegramSetup,
  apply: applyTelegramSetup,
});
