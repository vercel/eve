import type { ScenarioAppDescriptor } from "#testing/scenario-app.js";

export const TELEGRAM_ROUTE_PORTABILITY_DESCRIPTOR: ScenarioAppDescriptor = {
  files: {
    "agent/channels/telegram.ts": `import { telegramChannel } from "eve/channels/telegram";

export default telegramChannel();
`,
  },
  name: "telegram-route-portability",
};
