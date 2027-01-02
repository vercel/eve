import {
  type ConnectionIdentity,
  type IntegrationEntry,
  channelEntries,
  connectionEntries,
  connectionProtocols as protocolsForIdentity,
  extensionEntries,
  instrumentationEntries,
  memoryEntries,
} from "@eve/catalog";
import { compareForGallery } from "./gallery";
import type { LogoKey } from "./logos";

/**
 * The docs integration gallery layers presentation (logo, keywords, setup
 * markdown, auth modes) on top of the shared identity catalog
 * (`@eve/catalog`). Identity — slug, name, kind, tagline, and a
 * connection's transport + model-facing description — comes from the catalog
 * and is never re-declared here; this module owns only the docs-facing overlay,
 * keyed by slug.
 */

export type IntegrationType = "channel" | "connection" | "extension" | "instrumentation" | "memory";

/** Wire protocol and transport identity types are owned by the shared catalog. */
export type { ConnectionProtocol, McpTransport, OpenApiTransport } from "@eve/catalog";
import type { ConnectionProtocol } from "@eve/catalog";

/**
 * How a connection authenticates. A mode uses either Vercel Connect (`user`,
 * `app`, or `jwtBearer`) or a server-side API key.
 */
export type AuthMode = "user" | "app" | "jwtBearer" | "apiKey";

interface ApiKeySpec {
  /** Server-side environment variable containing the API key. */
  env: string;
  /** Header used to send the API key. */
  header: string;
}

interface ConnectorSpec {
  /** Vercel Connect connector UID; defaults to the integration slug. */
  uid?: string;
  /** Service passed to `vercel connect create`; defaults to the connector UID. */
  service?: string;
  /** Optional `--name` value passed to `vercel connect create`. */
  name?: string;
}

interface ConnectionSetupSpec {
  /** Supported auth modes in display order; the first is the default. */
  authModes: AuthMode[];
  /** API-key wiring when `authModes` includes `apiKey`. */
  apiKey?: ApiKeySpec;
  /** Auth-mode-specific connector references and creation arguments. */
  connectors?: Partial<Record<Exclude<AuthMode, "apiKey">, ConnectorSpec>>;
  /** Optional provider-specific configure guidance, rendered as markdown. */
  configureNote?: string;
  /** Auth-mode-specific configure guidance, rendered as markdown. */
  configureNotes?: Partial<Record<AuthMode, string>>;
}

/**
 * Structured description of a connection consumed by the detail page to
 * generate Install, Quick start, and Configure content. Transport (`mcp`,
 * `openapi`) and `description` are filled from the shared catalog identity;
 * Auth modes, connectors, and configure notes are the docs-only overlay.
 */
export interface ConnectionSpec extends ConnectionSetupSpec {
  /** Model-facing description; defaults to the integration tagline. */
  description?: string;
  mcp?: ConnectionIdentity["mcp"];
  openapi?: ConnectionIdentity["openapi"];
}

/** A guide, package, or reference linked from an integration's Related resources section. */
export interface RelatedResource {
  title: string;
  description: string;
  href: string;
}

export interface Integration {
  /** URL slug and lookup key, derived once and reused everywhere. */
  slug: string;
  name: string;
  type: IntegrationType;
  /** Protocol badges shown on the gallery card (connections only). */
  protocols?: ConnectionProtocol[];
  /** One-line summary shown on the gallery card. */
  tagline: string;
  /** Brand logo key from `lib/integrations/logos`. */
  logo: LogoKey;
  /** Optional pill (e.g. "Chat SDK") shown next to the type label. */
  badge?: string;
  /** Canonical reference doc for deeper details. */
  docsHref: string;
  /** Searchable keywords beyond the name. */
  keywords?: string[];
  /**
   * Channels and extensions author their setup as markdown. Connections normally
   * generate it from `connection`, but may override Quick start and Configure.
   */
  install?: string;
  quickStart?: string;
  configure?: string;
  /** Structured connection spec; present only for `type: "connection"`. */
  connection?: ConnectionSpec;
  /** Guides and references shown after Configure; omitted when empty. */
  relatedResources?: RelatedResource[];
}

/** Shared by the GitHub, Linear, and GitHub Tools integrations Foreman builds on. */
const softwareFactoryGuide: RelatedResource = {
  title: "Build a software factory with eve",
  description:
    "Deploy Foreman, an eve agent system that turns GitHub issues or Linear tickets into reviewed draft pull requests while leaving merge decisions to humans.",
  href: "https://vercel.com/kb/guide/eve-software-factory",
};

/** Shared by the Slack, GitHub, Datadog, and Vercel integrations the incident response agent uses. */
const incidentResponseGuide: RelatedResource = {
  title: "Build an incident response SRE agent with eve",
  description:
    "Deploy a Slack-based investigation agent that connects to Datadog, GitHub, and Vercel, tests root-cause hypotheses, and posts evidence-linked findings in threads.",
  href: "https://vercel.com/kb/guide/eve-incident-sre-agent",
};

/** Shared by the Slack and Notion integrations the marketing team template publishes through. */
const marketingTeamGuide: RelatedResource = {
  title: "Run a marketing team from Slack with eve",
  description:
    "Deploy a Slack-facing lead agent that routes requests to marketing specialists who publish to Notion, Typefully, and Resend, with approval gates on irreversible actions.",
  href: "https://vercel.com/kb/guide/marketing-team-eve",
};

/** Docs presentation overlay shared by every integration kind. */
interface Presentation {
  logo: LogoKey;
  docsHref: string;
  keywords?: string[];
  /** Optional gallery pill (e.g. "Chat SDK") shown next to the type label. */
  badge?: string;
  /** Guides and references shown after Configure. */
  relatedResources?: RelatedResource[];
}

/** Channel overlay: presentation plus hand-authored setup markdown. */
interface ChannelPresentation extends Presentation {
  install: string;
  quickStart: string;
  configure: string;
}

/** Extension and memory overlays with hand-authored package setup. */
interface PackagePresentation extends Presentation {
  install: string;
  quickStart: string;
  configure: string;
}

type ExtensionPresentation = PackagePresentation;
type MemoryPresentation = PackagePresentation;

/** Connection overlay: presentation plus Connect auth/config details. */
interface ConnectionPresentation extends Omit<Presentation, "badge">, ConnectionSetupSpec {
  quickStart?: string;
  configure?: string;
}

const channelPresentations: Record<string, ChannelPresentation> = {
  "assistant-ui": {
    logo: "assistant-ui",
    docsHref: "https://www.assistant-ui.com/docs/runtimes/eve/quickstart",
    keywords: ["chat", "ui", "react", "components", "shadcn", "frontend", "hitl", "generative ui"],
    install: `Create an assistant-ui app with the eve template:

\`\`\`bash
npx create-assistant-ui@latest -t eve my-app
\`\`\`

For an existing app, follow the maintained [assistant-ui eve quickstart](https://www.assistant-ui.com/docs/runtimes/eve/quickstart). It owns the required eve agent, Next.js integration, UI components, and CSS setup.`,
    quickStart: `The template configures the eve agent, mounts \`withEve(withAui(...))\` in \`next.config.ts\`, and creates the assistant-ui runtime page. For an existing app, use the [assistant-ui eve quickstart](https://www.assistant-ui.com/docs/runtimes/eve/quickstart) before adding the runtime page so the eve server, UI components, and required styles are in place.`,
    configure: `The adapter uses eve's native HTTP channel and its existing session routes; it does not add a server channel or its own authentication. Configure the eve channel to authenticate browser users before production. The default eve policy rejects production browser traffic until you replace it with your application's auth policy.

If the app uses connections that can request authorization, mount the \`authorization\` data-part renderer described in the [assistant-ui eve runtime docs](https://www.assistant-ui.com/docs/runtimes/eve/overview#connector-authorization). The standard thread leaves unmatched authorization parts unrendered, so users cannot complete connector sign-in without it.`,
  },
  slack: {
    logo: "slack",
    docsHref: "/docs/channels/slack",
    keywords: ["chat", "messaging", "bot", "webhook"],
    install: `The eve CLI scaffolds the channel for you. \`eve add channel/slack\` writes \`agent/channels/slack.ts\`, adds \`@vercel/connect\`, and runs the Connect setup flow:

\`\`\`bash
eve add channel/slack
\`\`\`

To wire it up by hand instead, install the framework and the Connect SDK. Slack channels use [Vercel Connect](https://vercel.com/docs/connect) for both the outbound bot token and inbound webhook verification:

\`\`\`bash
npm install eve@latest @vercel/connect
\`\`\``,
    quickStart: `Create \`agent/channels/slack.ts\`. The channel name is derived from the filename, so no \`name\` field is needed:

\`\`\`ts
// agent/channels/slack.ts
import { slackChannel } from "eve/channels/slack";
import { connectSlackCredentials } from "@vercel/connect/eve";

export default slackChannel({
  credentials: connectSlackCredentials("slack/my-agent"),
});
\`\`\`

Link the project and pull OIDC env vars so Connect can authenticate locally:

\`\`\`bash
vercel link
vercel env pull
\`\`\``,
    configure: `Create a Slack Connect client and copy its UID (for example \`slack/my-agent\`), then attach this project as the webhook trigger destination at the route eve serves (\`/eve/v1/slack\`):

\`\`\`bash
vercel connect create slack --triggers
\`\`\`

The channel handles mentions, DMs, typing indicators, delivery, and human-in-the-loop consent with sensible defaults. See the [Slack channel docs](/docs/channels/slack) for customizing each behavior.`,
    relatedResources: [marketingTeamGuide, incidentResponseGuide],
  },
  discord: {
    logo: "discord",
    docsHref: "/docs/channels/discord",
    keywords: ["chat", "messaging", "bot", "guild"],
    install: `Add this channel from eve's registry. This writes \`agent/channels/discord.ts\`:

\`\`\`bash
eve add channel/discord
\`\`\``,
    quickStart: `Create \`agent/channels/discord.ts\`:

\`\`\`ts
// agent/channels/discord.ts
import { discordChannel } from "eve/channels/discord";

export default discordChannel({
  credentials: {
    botToken: () => process.env.DISCORD_BOT_TOKEN!,
    publicKey: () => process.env.DISCORD_PUBLIC_KEY!,
  },
});
\`\`\``,
    configure: `Create a Discord application, add a bot, and set the interactions endpoint URL to the route eve serves (\`/eve/v1/discord\`). Provide the bot token and public key through environment variables. See the [Discord channel docs](/docs/channels/discord) for intents and slash-command setup.`,
  },
  teams: {
    logo: "teams",
    docsHref: "/docs/channels/teams",
    keywords: ["chat", "messaging", "bot", "microsoft"],
    install: `Add Teams from eve's registry. The guided setup runs the [Vercel Connect](https://vercel.com/docs/connect) CLI and writes \`agent/channels/teams.ts\`:

\`\`\`bash
eve add channel/teams
\`\`\``,
    quickStart: `Create \`agent/channels/teams.ts\`:

\`\`\`ts
// agent/channels/teams.ts
import { connectTeamsCredentials } from "@vercel/connect/eve";
import { teamsChannel } from "eve/channels/teams";

export default teamsChannel({
  credentials: connectTeamsCredentials("microsoft-teams/my-agent"),
});
\`\`\``,
    configure: `Vercel Connect creates and installs a managed Microsoft Teams app, including administrator consent, and routes verified activities to the route eve serves (\`/eve/v1/teams\`). To register an Azure Bot yourself instead, see the [Teams channel docs](/docs/channels/teams) for self-managed credentials.`,
  },
  telegram: {
    logo: "telegram",
    docsHref: "/docs/channels/telegram",
    keywords: ["chat", "messaging", "bot"],
    install: `Add Telegram from eve's registry, then follow the guided Connect or portable credential setup:

\`\`\`bash
eve add channel/telegram
\`\`\``,
    quickStart: `Create \`agent/channels/telegram.ts\`:

\`\`\`ts
import { connectTelegramCredentials } from "@vercel/connect/eve";
import { telegramChannel } from "eve/channels/telegram";

export default telegramChannel({
  botUsername: "my_bot",
  credentials: connectTelegramCredentials("telegram/my-agent"),
});
\`\`\``,
    configure: `Create a bot by sending \`/newbot\` to [@BotFather](https://t.me/BotFather). Connect-backed setup stores the bot token in a Telegram connector, registers the bot's webhook, and routes verified updates to \`/eve/v1/telegram\`. With portable credentials, deploy first, then call \`setWebhook\` for that route with your secret token. See the [Telegram channel docs](/docs/channels/telegram) for group privacy and command setup.`,
  },
  twilio: {
    logo: "twilio",
    docsHref: "/docs/channels/twilio",
    keywords: ["sms", "voice", "calls", "phone", "transcription"],
    install: `Add this channel from eve's registry. This writes \`agent/channels/twilio.ts\`:

\`\`\`bash
eve add channel/twilio
\`\`\``,
    quickStart: `Create \`agent/channels/twilio.ts\`. \`allowFrom\` is required and gates who can reach the inbound hooks:

\`\`\`ts
// agent/channels/twilio.ts
import { twilioChannel } from "eve/channels/twilio";

export default twilioChannel({
  allowFrom: "+15551234567",
  messaging: { from: "+15557654321" },
});
\`\`\`

\`\`\`bash
TWILIO_ACCOUNT_SID=AC...   # required for default outbound SMS
TWILIO_AUTH_TOKEN=...      # required for inbound signature verification
\`\`\``,
    configure: `In the Twilio console, point your number's Messaging webhook at \`/eve/v1/twilio/messages\` and its Voice webhook at \`/eve/v1/twilio/voice\`. Inbound calls are answered with speech gathering, and the transcript feeds the same session SMS uses. See the [Twilio channel docs](/docs/channels/twilio) for dispatch, streaming, and voice specifics.`,
  },
  blooio: {
    logo: "blooio",
    docsHref: "https://github.com/Blooio/eve-channel-blooio#readme",
    badge: "Provider official",
    keywords: [
      "imessage",
      "rcs",
      "sms",
      "blooio",
      "tapback",
      "typing",
      "read receipt",
      "poll",
      "group",
    ],
    install: `\`eve-channel-blooio@0.3.0\` cannot receive and reply to messages on eve 1.x. It requires an updated package release.

Registry command:

\`\`\`bash
eve add channel/blooio
\`\`\``,
    quickStart: `Create \`agent/channels/blooio.ts\`:

\`\`\`ts
// agent/channels/blooio.ts
import { blooioChannel } from "eve-channel-blooio";

export default blooioChannel();
\`\`\`

Blooio is a native eve channel built on \`defineChannel\`, not a Chat SDK adapter. See the [eve-channel-blooio README](https://github.com/Blooio/eve-channel-blooio#readme) for the full \`BlooioHandle\` surface: reactions, typing indicators, read receipts, polls, groups, capability checks, and history.`,
    configure: `Set \`BLOOIO_API_KEY\` (a \`bl_live_...\` key) and \`BLOOIO_WEBHOOK_SECRET\` (\`whsec_...\`), then point a Blooio webhook at \`/eve/v1/blooio\`:

\`\`\`bash
curl -X POST https://api.blooio.com/v4/webhooks \\
  -H "Authorization: Bearer $BLOOIO_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "url": "https://your-app.vercel.app/eve/v1/blooio", "event_types": ["*"] }'
\`\`\`

Blooio signs every delivery with \`X-Blooio-Signature: t=<unix>,v1=<hmac_sha256>\`; the channel verifies it and rejects timestamps older than 5 minutes. Inbound media is re-hosted at servable URLs and forwarded to the model as multimodal file parts.`,
  },
  github: {
    logo: "github",
    docsHref: "/docs/channels/github",
    keywords: ["issues", "pull requests", "app", "webhook", "code"],
    install: `Add this channel from eve's registry to create a Vercel Connect GitHub App, route verified webhooks, and write \`agent/channels/github.ts\`:

\`\`\`bash
eve add channel/github
\`\`\``,
    quickStart: `The guided setup writes \`agent/channels/github.ts\`:

\`\`\`ts
// agent/channels/github.ts
import { connectGitHubCredentials } from "@vercel/connect/eve";
import { githubChannel } from "eve/channels/github";

export default githubChannel({
  credentials: connectGitHubCredentials("github/my-agent"),
});
\`\`\``,
    configure: `Sign in to Vercel, then let the guided flow create or link a project, provision the GitHub App, and attach its verified webhook trigger to \`/eve/v1/github\`. Deploy, install the app from Vercel Connect, then add its \`@handle\` invocation token to a new issue, pull request, or review comment. GitHub may not autocomplete or render the token as a linked mention. See the [GitHub channel docs](/docs/channels/github) for permissions and events.`,
    relatedResources: [softwareFactoryGuide, incidentResponseGuide],
  },
  "linear-agent": {
    logo: "linear",
    docsHref: "/docs/channels/linear",
    keywords: ["issues", "comments", "agent sessions", "developer preview", "webhook"],
    install: `Add this channel from eve's registry to create a Vercel Connect client, route verified Agent Session events, and write \`agent/channels/linear.ts\`:

\`\`\`bash
eve add channel/linear
\`\`\``,
    quickStart: `The guided setup writes \`agent/channels/linear.ts\`:

\`\`\`ts
// agent/channels/linear.ts
import { connectLinearCredentials } from "@vercel/connect/eve";
import { linearChannel } from "eve/channels/linear";

export default linearChannel({
  credentials: connectLinearCredentials("linear/my-agent"),
});
\`\`\``,
    configure: `Sign in to Vercel, then let the guided flow create or link a project, provision the Linear app, and attach its verified AgentSessionEvent trigger to \`/eve/v1/linear\`. Deploy, install the app in your Linear workspace from Vercel Connect, then delegate an issue or mention the agent. See the [Linear channel docs](/docs/channels/linear) for Agent Activity behavior.`,
    relatedResources: [softwareFactoryGuide],
  },
  eve: {
    logo: "eve",
    docsHref: "/docs/channels/eve",
    keywords: [
      "web",
      "chat",
      "ui",
      "embed",
      "frontend",
      "next.js",
      "svelte",
      "sveltekit",
      "tanstack",
      "nuxt",
      "vue",
      "react",
      "solid",
    ],
    install: `The eve CLI scaffolds the full Next.js web chat app alongside \`agent/channels/eve.ts\`:

\`\`\`bash
eve add channel/web
\`\`\`

To wire it up by hand instead — including into a Svelte, Nuxt, Solid, or TanStack Start app you already have — install the framework:

\`\`\`bash
npm install eve@latest
\`\`\``,
    quickStart: `The eve channel is on by default. Add \`agent/channels/eve.ts\` only when you want to override the default session routes or auth:

\`\`\`ts
// agent/channels/eve.ts
import { eveChannel } from "eve/channels/eve";
import { localDev, placeholderAuth, vercelOidc } from "eve/channels/auth";

export default eveChannel({
  auth: [vercelOidc(), localDev(), placeholderAuth()],
});
\`\`\`

Point your frontend at the session routes eve serves (\`/eve/v1/session\`) and stream responses with the eve web client. Next.js, Nuxt, Svelte, and TanStack Start each have an integration that mounts those routes on your app's own origin, so there's no CORS to configure and no URL env var to keep in sync:

- **Next.js.** Wrap \`next.config.ts\` with \`withEve()\` from \`eve/next\`, then call \`useEveAgent()\` from \`eve/react\`. See the [Next.js guide](/docs/guides/frontend/nextjs).
- **Nuxt.** Add \`"eve/nuxt"\` to \`modules\` in \`nuxt.config.ts\`; the \`useEveAgent()\` composable from \`eve/vue\` is auto-imported. See the [Nuxt guide](/docs/guides/frontend/nuxt).
- **Svelte.** Add the \`eveSvelteKit()\` Vite plugin before \`sveltekit()\` in \`vite.config.ts\`, then call \`useEveAgent()\` from \`eve/svelte\`. See the [SvelteKit guide](/docs/guides/frontend/sveltekit).
- **TanStack Start.** Add the \`eveTanStack()\` Vite plugin to \`vite.config.ts\` next to \`nitro()\`, then call \`useEveAgent()\` from \`eve/react\`. See the [TanStack Start guide](/docs/guides/frontend/tanstack).
- **Solid.** Add the \`eveVite()\` Vite plugin from \`eve/vite\` to \`vite.config.ts\`, then call \`useEveAgent()\` from \`eve/solid\`. A client-rendered Solid 2 app deploys to Vercel with \`eveVite()\` alone; a server-rendered one also adds \`nitro()\` from \`nitro/vite\`. See the [Solid guide](/docs/guides/frontend/use-eve-agent-solid).
- **Other Vite apps.** Add the \`eveVite()\` Vite plugin from \`eve/vite\` to \`vite.config.ts\`. See the [Vite guide](/docs/guides/frontend/vite).

On any other stack, wire it up by hand: run the agent as its own service and proxy \`/eve/v1/**\` to it, or pass its origin as \`baseUrl\` to \`useEveAgent()\` and enable \`cors\` on the channel. Server-side code and custom UIs can call the routes through \`Client\` from \`eve/client\`.`,
    configure: `The eve channel needs no third-party provisioning. Its default auth policy permits local development and verified Vercel OIDC callers, and rejects other production requests. Configure your app's authentication before accepting browser requests in production. Enable \`cors\` only when a browser reaches the channel from another origin. See the [eve channel docs](/docs/channels/eve), the [Frontend guide](/docs/guides/frontend), and the per-framework guides for [Next.js](/docs/guides/frontend/nextjs), [Nuxt](/docs/guides/frontend/nuxt), [SvelteKit](/docs/guides/frontend/sveltekit), [Solid](/docs/guides/frontend/use-eve-agent-solid), and [TanStack Start](/docs/guides/frontend/tanstack).`,
  },
  "chat-sdk-gchat": {
    logo: "googlechat",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Chat SDK",
    keywords: ["chat sdk", "google chat", "spaces", "bot"],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/gchat.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-gchat
\`\`\``,
    quickStart: `Create \`agent/channels/gchat.ts\`. Register Chat SDK handlers on \`bot\`, call \`send\` to hand each turn to eve, and export the channel:

\`\`\`ts
// agent/channels/gchat.ts
import { createGoogleChatAdapter } from "@chat-adapter/gchat";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    gchat: createGoogleChatAdapter({
      endpointUrl: process.env.GOOGLE_CHAT_ENDPOINT_URL!,
      botUserId: process.env.GOOGLE_CHAT_BOT_USER_ID!,
    }),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

Credentials come from the \`createGoogleChatAdapter\` config or the adapter's environment variables; see the [Google Chat adapter docs](https://chat-sdk.dev/adapters/official/gchat).`,
    configure: `Set \`GOOGLE_CHAT_ENDPOINT_URL\` to the exact deployed \`/eve/v1/gchat\` URL and choose **HTTP endpoint URL** as the Chat app's authentication audience. Set \`GOOGLE_CHAT_BOT_USER_ID\` to the app's canonical \`users/...\` identity. Configure service-account credentials or Application Default Credentials as described in the [Google Chat adapter docs](https://chat-sdk.dev/adapters/official/gchat). The adapter owns provider auth, verification, and delivery, while eve owns session dispatch, streaming, typing, and human-in-the-loop. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for routes, streaming, and state options.`,
  },
  "chat-sdk-whatsapp": {
    logo: "whatsapp",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Chat SDK",
    keywords: ["chat sdk", "whatsapp", "business cloud", "messaging"],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/whatsapp.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-whatsapp
\`\`\``,
    quickStart: `Create \`agent/channels/whatsapp.ts\`. Register Chat SDK handlers on \`bot\`, call \`send\` to hand each turn to eve, and export the channel:

\`\`\`ts
// agent/channels/whatsapp.ts
import { createWhatsAppAdapter } from "@chat-adapter/whatsapp";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: { whatsapp: createWhatsAppAdapter() },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // WhatsApp can't edit sent messages, so send each reply whole.
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

Credentials come from the \`createWhatsAppAdapter\` config or the adapter's environment variables; see the [WhatsApp adapter docs](https://chat-sdk.dev/adapters/official/whatsapp).`,
    configure: `The adapter mounts its webhook at \`/eve/v1/whatsapp\`. Point your WhatsApp Business Cloud webhook at it. The adapter owns provider auth, verification, and delivery, while eve owns session dispatch, streaming, typing, and human-in-the-loop. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for routes, streaming, and state options.`,
  },
  "chat-sdk-x": {
    logo: "x",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Chat SDK",
    keywords: ["chat sdk", "x", "twitter", "mentions", "dms"],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/x.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-x
\`\`\``,
    quickStart: `Create \`agent/channels/x.ts\`. Register Chat SDK handlers on \`bot\`, call \`send\` to hand each turn to eve, and export the channel:

\`\`\`ts
// agent/channels/x.ts
import { createXAdapter } from "@chat-adapter/x";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: { x: createXAdapter() },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // X buffers replies and posts once rather than editing a streamed message.
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onDirectMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

For a DM-only agent, keep \`bot.onDirectMessage\` and remove the \`bot.onNewMention\` and \`bot.onSubscribedMessage\` handlers. Configure the app's credentials and webhook before deploying.`,
    configure: `Follow the [X adapter documentation](https://chat-sdk.dev/adapters/official/x) to configure authentication, webhook verification, and Activity API subscriptions. Register the deployed agent's \`/eve/v1/x\` route as the X webhook URL. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve route and state options.`,
  },
  "chat-sdk-messenger": {
    logo: "messenger",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Chat SDK",
    keywords: ["chat sdk", "messenger", "facebook", "bot"],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/messenger.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-messenger
\`\`\``,
    quickStart: `Create \`agent/channels/messenger.ts\`. Register Chat SDK handlers on \`bot\`, call \`send\` to hand each turn to eve, and export the channel:

\`\`\`ts
// agent/channels/messenger.ts
import { createMessengerAdapter } from "@chat-adapter/messenger";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: { messenger: createMessengerAdapter() },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // Messenger can't edit sent messages, so send each reply whole.
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

Credentials come from the \`createMessengerAdapter\` config or the adapter's environment variables; see the [Messenger adapter docs](https://chat-sdk.dev/adapters/official/messenger).`,
    configure: `The adapter mounts its webhook at \`/eve/v1/messenger\`. Point your Messenger webhook at it. The adapter owns provider auth, verification, and delivery, while eve owns session dispatch, streaming, typing, and human-in-the-loop. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for routes, streaming, and state options.`,
  },
  "chat-sdk-zernio": {
    logo: "zernio",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: [
      "chat sdk",
      "zernio",
      "instagram",
      "facebook",
      "x",
      "twitter",
      "telegram",
      "whatsapp",
      "bluesky",
      "reddit",
    ],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/zernio.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-zernio
\`\`\``,
    quickStart: `Create \`agent/channels/zernio.ts\`:

\`\`\`ts
// agent/channels/zernio.ts
import { createZernioAdapter } from "@zernio/chat-sdk-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    zernio: createZernioAdapter(),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // Most Zernio platforms cannot edit sent messages.
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

See the [Zernio adapter documentation](https://chat-sdk.dev/adapters/vendor-official/zernio) for supported events, capabilities, and credentials.`,
    configure: `Enable Zernio's inbox addon and connect your social accounts. Set a read-write \`ZERNIO_API_KEY\` and \`ZERNIO_WEBHOOK_SECRET\`, then send \`message.received\` and \`comment.received\` events to \`/eve/v1/zernio\`. Zernio provides one adapter for Instagram, Facebook, X, Telegram, WhatsApp, Bluesky, and Reddit. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  "chat-sdk-velt": {
    logo: "velt",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: [
      "chat sdk",
      "velt",
      "comments",
      "collaboration",
      "documents",
      "canvas",
      "pdf",
      "video",
    ],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/velt.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-velt
\`\`\``,
    quickStart: `Create \`agent/channels/velt.ts\`:

\`\`\`ts
// agent/channels/velt.ts
import { createVeltAdapter } from "@veltdev/chat-sdk-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    velt: createVeltAdapter({
      apiKey: process.env.VELT_API_KEY!,
      webhookSecret: process.env.VELT_WEBHOOK_SECRET!,
      botUserId: "my-agent",
      botUserName: "My Agent",
    }),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

See the [Velt adapter documentation](https://chat-sdk.dev/adapters/vendor-official/velt) for supported events, capabilities, and credentials.`,
    configure: `Create a Velt bot user and webhook, set \`VELT_API_KEY\` and \`VELT_WEBHOOK_SECRET\`, then send comment events to \`/eve/v1/velt\`. The adapter maps documents to channels, annotations to threads, and comments to messages. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  "chat-sdk-sendblue": {
    logo: "sendblue",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: ["chat sdk", "sendblue", "imessage", "sms", "rcs", "tapbacks", "phone"],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/sendblue.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-sendblue
\`\`\``,
    quickStart: `Create \`agent/channels/sendblue.ts\`:

\`\`\`ts
// agent/channels/sendblue.ts
import { createSendblueAdapter } from "chat-adapter-sendblue";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    sendblue: createSendblueAdapter({
      allowedServices: ["iMessage", "SMS", "RCS"],
      webhookSecret: process.env.SENDBLUE_WEBHOOK_SECRET!,
    }),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

See the [Sendblue adapter documentation](https://chat-sdk.dev/adapters/vendor-official/sendblue) for supported events, capabilities, and credentials.`,
    configure: `Set \`SENDBLUE_API_KEY\`, \`SENDBLUE_API_SECRET\`, \`SENDBLUE_FROM_NUMBER\`, and \`SENDBLUE_WEBHOOK_SECRET\`. Configure Sendblue to send the matching secret in the \`sb-signing-secret\` header, and point its webhook at \`/eve/v1/sendblue\`. The adapter also supports tapbacks, typing indicators, delivery callbacks, and number lookup. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  "chat-sdk-novu": {
    logo: "novu",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: [
      "chat sdk",
      "novu",
      "slack",
      "teams",
      "whatsapp",
      "telegram",
      "email",
      "multichannel",
    ],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/novu.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-novu
\`\`\``,
    quickStart: `Create \`agent/channels/novu.ts\`:

\`\`\`ts
// agent/channels/novu.ts
import { createNovuAdapter } from "@novu/chat-sdk-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    novu: createNovuAdapter(),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

See the [Novu adapter documentation](https://chat-sdk.dev/adapters/vendor-official/novu) for supported events, capabilities, and credentials.`,
    configure: `Run \`npx novu connect --runtime chat-sdk\` to authenticate Novu, choose a channel, and create the required environment variables. Novu manages provider credentials, identity, delivery, and conversation history across its supported channels. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  "chat-sdk-liveblocks": {
    logo: "liveblocks",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: [
      "chat sdk",
      "liveblocks",
      "comments",
      "collaboration",
      "threads",
      "mentions",
      "reactions",
    ],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/liveblocks.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-liveblocks
\`\`\``,
    quickStart: `Create \`agent/channels/liveblocks.ts\`:

\`\`\`ts
// agent/channels/liveblocks.ts
import { createLiveblocksAdapter } from "@liveblocks/chat-sdk-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    liveblocks: createLiveblocksAdapter({
      apiKey: process.env.LIVEBLOCKS_SECRET_KEY!,
      webhookSecret: process.env.LIVEBLOCKS_WEBHOOK_SECRET!,
      botUserId: "my-agent",
      botUserName: "My Agent",
      resolveUsers: async ({ userIds }) =>
        userIds.map((id) => (id === "my-agent" ? { name: "My Agent" } : undefined)),
    }),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

See the [Liveblocks adapter documentation](https://chat-sdk.dev/adapters/vendor-official/liveblocks) for supported events, capabilities, and credentials.`,
    configure: `Create a Liveblocks webhook for \`commentCreated\`, set \`LIVEBLOCKS_SECRET_KEY\` and \`LIVEBLOCKS_WEBHOOK_SECRET\`, and send events to \`/eve/v1/liveblocks\`. Keep \`botUserId\` and \`resolveUsers\` aligned with the bot's identity so the adapter can detect mentions. Replace the example resolver with your app's user lookup when you need names for other users. The adapter maps rooms to channels, comment threads to threads, and comments to messages. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  linq: {
    logo: "linq",
    docsHref: "/docs/channels/linq",
    badge: "First-party",
    keywords: ["linq", "imessage", "sms", "apple messages", "tapbacks", "phone"],
    install: `Add Linq from eve's registry, then follow the guided Connect or portable credential setup:

\`\`\`bash
eve add channel/linq
\`\`\``,
    quickStart: `Create \`agent/channels/linq.ts\`:

\`\`\`ts
import { connectLinqCredentials } from "@vercel/connect/eve";
import { linqChannel } from "eve/channels/linq";

export default linqChannel({
  credentials: connectLinqCredentials("linq/my-agent"),
});
\`\`\``,
    configure: `The guided setup can provision a managed Linq line with Vercel Connect or collect portable credentials. Connect-backed setup creates a native Linq connector and routes verified triggers to \`/eve/v1/linq\`; with portable credentials, deploy first, then create a signed Linq webhook for that route.`,
  },
  "chat-sdk-kapso": {
    logo: "kapso",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: ["chat sdk", "kapso", "whatsapp", "meta", "business", "buttons", "media"],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/kapso.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-kapso
\`\`\``,
    quickStart: `Create \`agent/channels/kapso.ts\`:

\`\`\`ts
// agent/channels/kapso.ts
import { createKapsoAdapter } from "@kapso/chat-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    kapso: createKapsoAdapter({
      kapsoApiKey: process.env.KAPSO_API_KEY!,
      phoneNumberId: process.env.KAPSO_PHONE_NUMBER_ID!,
      webhookSecret: process.env.KAPSO_WEBHOOK_SECRET!,
    }),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // WhatsApp can't edit sent messages, so send each reply whole.
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

See the [Kapso adapter documentation](https://chat-sdk.dev/adapters/vendor-official/kapso) for supported events, capabilities, and credentials.`,
    configure: `Connect a WhatsApp number in Kapso, set \`KAPSO_API_KEY\`, \`KAPSO_PHONE_NUMBER_ID\`, and \`KAPSO_WEBHOOK_SECRET\`, then point the Kapso webhook at \`/eve/v1/kapso\`. Use this provider-managed option when you do not want to integrate directly with the WhatsApp Cloud API. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  photon: {
    logo: "photon",
    docsHref: "/docs/channels/photon",
    badge: "First-party",
    keywords: ["imessage", "apple messages", "photon", "sms", "phone"],
    install: `Add Photon from eve's registry, then follow the guided project, phone, and deployment setup:

\`\`\`bash
eve add channel/photon-imessage
\`\`\``,
    quickStart: `Create \`agent/channels/photon.ts\`:

\`\`\`ts
import { connectPhotonCredentials } from "@vercel/connect/eve";
import { photonIMessageChannel } from "eve/channels/photon";

export default photonIMessageChannel({
  credentials: connectPhotonCredentials("photon/my-agent"),
});
\`\`\``,
    configure: `The guided setup can create a dedicated Photon project or use existing credentials, register your phone, and choose Vercel Connect or portable environment credentials. Connect-backed setup creates a native Photon connector and routes verified triggers to \`/eve/v1/photon\`; portable setup registers a signed Photon webhook directly.`,
  },

  "chat-sdk-dial": {
    logo: "dial",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: ["chat sdk", "dial", "sms", "mms", "imessage", "voice", "phone", "calls"],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/dial.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-dial
\`\`\``,
    quickStart: `Create \`agent/channels/dial.ts\`:

\`\`\`ts
// agent/channels/dial.ts
import { createDialAdapter } from "@getdial/chat-sdk-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    dial: createDialAdapter({
      apiKey: process.env.DIAL_API_KEY!,
      fromNumberId: process.env.DIAL_FROM_NUMBER_ID!,
      webhookSecret: process.env.DIAL_WEBHOOK_SECRET!,
    }),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // Text messages can't be edited after they're sent, so send each reply whole.
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

See the [Dial adapter documentation](https://chat-sdk.dev/adapters/vendor-official/dial) for supported events, capabilities, and credentials.`,
    configure: `Create a Dial number, set \`DIAL_API_KEY\`, \`DIAL_FROM_NUMBER_ID\`, and \`DIAL_WEBHOOK_SECRET\`, then point its webhook at \`/eve/v1/dial\`. Dial maps each phone-number pair to a thread and delivers SMS, MMS, iMessage, and voice transcripts. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  "chat-sdk-agentphone": {
    logo: "agentphone",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: ["chat sdk", "agentphone", "sms", "mms", "imessage", "voice", "phone", "calls"],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/agentphone.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-agentphone
\`\`\``,
    quickStart: `Create \`agent/channels/agentphone.ts\`:

\`\`\`ts
// agent/channels/agentphone.ts
import { createAgentPhoneAdapter } from "@agentphone/chat-sdk-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    agentphone: createAgentPhoneAdapter({
      apiKey: process.env.AGENTPHONE_API_KEY!,
      agentId: process.env.AGENTPHONE_AGENT_ID!,
      webhookSecret: process.env.AGENTPHONE_WEBHOOK_SECRET!,
    }),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // Text messages can't be edited after they're sent, so send each reply whole.
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

See the [AgentPhone adapter documentation](https://chat-sdk.dev/adapters/vendor-official/agentphone) for supported events, capabilities, and credentials.`,
    configure: `Create an AgentPhone agent, set \`AGENTPHONE_API_KEY\`, \`AGENTPHONE_AGENT_ID\`, and \`AGENTPHONE_WEBHOOK_SECRET\`, then point its webhook at \`/eve/v1/agentphone\`. The adapter handles SMS, MMS, iMessage, and completed voice-call transcripts. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  "chat-sdk-lark": {
    logo: "lark",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: ["chat sdk", "lark", "feishu", "bytedance", "cardkit", "messaging"],
    install: `eve's Chat SDK bridge does not support Lark's WebSocket transport. This channel cannot receive messages until the bridge supports non-webhook events.

Registry command:

\`\`\`bash
eve add channel/chat-sdk-lark
\`\`\``,
    quickStart: `Create \`agent/channels/lark.ts\`:

\`\`\`ts
// agent/channels/lark.ts
import { createLarkAdapter } from "@larksuite/vercel-chat-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    lark: createLarkAdapter(),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

await bot.initialize();

export default channel;
\`\`\`

See the [Lark / Feishu adapter documentation](https://chat-sdk.dev/adapters/vendor-official/lark) for all supported events and credentials.`,
    configure: `Create a Lark or Feishu app and set \`LARK_APP_ID\` and \`LARK_APP_SECRET\`. For an app created on \`open.larksuite.com\`, set \`LARK_DOMAIN=lark\`; the adapter defaults to Feishu. The adapter requires a long-lived Node.js process for its WebSocket connection. This is a vendor-official Chat SDK adapter built on the official Lark Node SDK. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  "chat-sdk-beeper": {
    logo: "beeper",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: ["chat sdk", "matrix", "beeper", "encrypted chat", "e2ee", "signal", "instagram"],
    install: `eve's Chat SDK bridge does not support Matrix sync. This channel cannot receive messages until the bridge supports non-webhook events.

Registry command:

\`\`\`bash
eve add channel/chat-sdk-beeper
\`\`\``,
    quickStart: `Create \`agent/channels/beeper.ts\`:

\`\`\`ts
// agent/channels/beeper.ts
import { createMatrixAdapter } from "@beeper/chat-adapter-matrix";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    matrix: createMatrixAdapter(),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

await bot.initialize();

export default channel;
\`\`\`

See the [Beeper Matrix adapter documentation](https://chat-sdk.dev/adapters/vendor-official/matrix) for all supported events and credentials.`,
    configure: `Set the Matrix homeserver, access token, and bot identity environment variables documented by Beeper. This adapter consumes Matrix sync rather than webhooks and needs a long-lived process. It requires Node.js 22 or newer and a durable state adapter in production. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
  "chat-sdk-resend": {
    logo: "resend",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: [
      "chat sdk",
      "email",
      "resend",
      "inbound email",
      "transactional email",
      "attachments",
    ],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/resend.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-resend
\`\`\``,
    quickStart: `Create \`agent/channels/resend.ts\`:

\`\`\`ts
// agent/channels/resend.ts
import { createResendAdapter } from "@resend/chat-sdk-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: {
    resend: createResendAdapter({
      fromAddress: process.env.RESEND_FROM_ADDRESS!,
      fromName: "My Agent",
    }),
  },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // Email can't be edited after it's sent, so send each reply whole.
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

export default channel;
\`\`\`

See the [Email (Resend) adapter documentation](https://chat-sdk.dev/adapters/vendor-official/resend) for all supported events and credentials.`,
    configure: `Verify a sending domain in Resend, set \`RESEND_API_KEY\`, \`RESEND_WEBHOOK_SECRET\`, and \`RESEND_FROM_ADDRESS\`, then point the Resend inbound webhook at \`/eve/v1/resend\`. This is a vendor-official Chat SDK adapter. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
    relatedResources: [
      {
        title: "Give your eve agent an email inbox with Resend",
        description:
          "Wire an eve agent to email through the Chat SDK channel and Resend adapter so it can hold threaded, multi-turn conversations, send proactive messages, and process attachments.",
        href: "https://vercel.com/kb/guide/eve-agent-with-resend",
      },
    ],
  },
  "chat-sdk-gmail": {
    logo: "gmail",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Chat SDK",
    keywords: ["chat sdk", "gmail", "email", "google workspace", "pubsub", "oauth"],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/gmail.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-gmail
\`\`\``,
    quickStart: `Create \`agent/channels/gmail.ts\`:

\`\`\`ts
// agent/channels/gmail.ts
import { createGmailAdapter } from "@chat-adapter/gmail";
import { createRedisState } from "@chat-adapter/state-redis";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const gmail = createGmailAdapter();

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: { gmail },
  state: createRedisState({ keyPrefix: "gmail-agent" }),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // Gmail sends email once and cannot edit an in-progress response.
  streaming: false,
});

bot.onNewMention(async (thread: Thread, message: Message) => {
  await thread.subscribe();
  await send(messageContentOf(message), { thread });
});

bot.onSubscribedMessage(async (thread: Thread, message: Message) => {
  await send(messageContentOf(message), { thread });
});

await bot.initialize();

export default channel;
\`\`\`

**Installing or deploying this channel does not start Gmail listening.** After configuring credentials and Pub/Sub, run the maintenance job once as described under [Configure](#configure). Otherwise, registration waits until the first successful daily job.

Gmail receives only messages with the configured handoff label. Responses are sent after the turn completes because email cannot edit an in-progress response. The registry installs Redis-backed state so Gmail's cursor, delivery receipts, and lock survive serverless invocations. See the [Gmail adapter documentation](https://chat-sdk.dev/adapters/official/gmail) for credentials, label selection, and delivery semantics.`,
    configure: `Enable the Gmail API and Pub/Sub, then configure user-context OAuth for the mailbox, an authenticated wrapped Pub/Sub push subscription, and a Gmail handoff-label ID. Set \`GMAIL_MAILBOX\`, \`GMAIL_LABEL_ID\`, \`GMAIL_CLIENT_ID\`, \`GMAIL_CLIENT_SECRET\`, \`GMAIL_REFRESH_TOKEN\`, \`GMAIL_PUBSUB_AUDIENCE\`, \`GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL\`, \`GMAIL_SUBSCRIPTION\`, and \`GMAIL_TOPIC_NAME\`. Set \`REDIS_URL\` to a durable Redis connection URL; Upstash REST credentials are not compatible with this adapter. The adapter mounts its authenticated Pub/Sub webhook at \`/eve/v1/gmail\`.

The registry also writes \`agent/schedules/gmail-maintenance.ts\`, which calls \`gmail.watch()\` on a daily \`0 9 * * *\` schedule (09:00 UTC on Vercel) to register or renew Gmail's watch. Adjust the cadence for your host and plan. Incoming Pub/Sub webhooks run synchronization from the saved cursor; the schedule does not process messages. Do not call \`gmail.sync()\` from this schedule or at startup: the generated message handlers use \`send()\`, which requires an active Chat SDK webhook context. Missed changes can be picked up by a later successful webhook, but this scaffold does not provide an independent recovery sync.

### Start listening — required after deployment

**Run the maintenance job once after configuring credentials, deploying, and setting up Pub/Sub.** Installing the channel or deploying the app does not register Gmail's watch. Without this step, registration waits until the first successful daily job.

From your linked Vercel project:

\`\`\`bash
vercel schedules invoke eve.gmail-maintenance
\`\`\`

For an agent added with \`withEve\`, the schedule name includes the agent's name, such as \`eve.support.gmail-maintenance\`. Run \`vercel schedules list\` to find it. Confirm the job succeeds in Vercel runtime logs before testing email. The job calls \`gmail.watch()\` using the deployed credentials and Redis state; the daily schedule then renews it. You do not need a faster cron schedule to start listening immediately.

**Existing labelled mail is not imported on first setup.** The first successful \`watch()\` initializes the cursor at registration time. Send a new message from another account and apply the handoff label after initialization. Later watch renewals preserve the existing cursor. See the [Gmail adapter setup guide](https://chat-sdk.dev/adapters/official/gmail#setup) for Google Cloud, Pub/Sub, OAuth scopes, and watch-renewal requirements.`,
  },
  "chat-sdk-inkbox": {
    logo: "inkbox",
    docsHref: "/docs/channels/chat-sdk",
    badge: "Provider official",
    keywords: [
      "chat sdk",
      "inkbox",
      "email",
      "sms",
      "mms",
      "imessage",
      "slack",
      "voice",
      "a2a",
      "multichannel",
    ],
    install: `Add this Chat SDK channel from eve's registry. This writes \`agent/channels/inkbox.ts\` and installs Chat SDK and its adapter dependencies:

\`\`\`bash
eve add channel/chat-sdk-inkbox
\`\`\``,
    quickStart: `Create \`agent/channels/inkbox.ts\`:

\`\`\`ts
// agent/channels/inkbox.ts
import { createInkboxAdapter } from "@inkbox/chat-sdk-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const inkbox = createInkboxAdapter({
  apiKey: process.env.INKBOX_API_KEY!,
  agentHandle: process.env.INKBOX_AGENT_HANDLE!,
  signingSecret: process.env.INKBOX_SIGNING_SECRET!,
  // Ignore Slack bot messages to avoid reply loops, and ignore A2A by default
  // because A2A replies require explicit task-bound inkbox.send() handlers.
  onMessage: (message) =>
    message.route.channel !== "a2a" &&
    !(message.route.channel === "slack" && message.isBot === true),
});

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: { inkbox },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // Email and phone messages can't be edited after they're sent, so send each reply whole.
  streaming: false,
});

async function handleMessage(thread: Thread, message: Message) {
  await thread.subscribe();
  // Unresolved call observations have no messaging destination; record them without replying.
  if (inkbox.decodeThreadId(thread.id).channel === "voice") {
    await thread.setState({ lastCall: { id: message.id, text: message.text } });
    return;
  }
  await send(messageContentOf(message), { thread });
}

bot.onNewMention(handleMessage);
bot.onSubscribedMessage(handleMessage);

export default channel;
\`\`\`

See the [Inkbox Chat SDK adapter README](https://github.com/inkbox-ai/inkbox/tree/main/adapters/chat-sdk) and [Inkbox eve example](https://github.com/inkbox-ai/inkbox/tree/main/examples/eve-agent) for supported events, voice-note transcription recovery, and A2A task handling.`,
    configure: `Create an identity-scoped API key in the [Inkbox Console](https://inkbox.ai/console) matching \`INKBOX_AGENT_HANDLE\`, create an identity webhook subscription pointing to \`POST /eve/v1/inkbox\`, and set \`INKBOX_API_KEY\`, \`INKBOX_AGENT_HANDLE\`, and \`INKBOX_SIGNING_SECRET\`. Organization-wide API keys are rejected by the adapter. Incoming webhooks are verified against \`INKBOX_SIGNING_SECRET\` using HMAC-SHA256 signatures (\`x-inkbox-signature\`, \`x-inkbox-timestamp\` within a 5-minute window, and \`x-inkbox-request-id\`).

**Conversation state:** The starter uses \`@chat-adapter/state-memory\` for local development. In production or multi-worker deployments, replace it with \`@chat-adapter/state-redis\` and \`REDIS_URL\` so Chat SDK subscriptions, voice-note transcription state, and persistent email retry keys survive restarts; eve owns durable agent execution and session history.

**Voice follow-up:** Completed-call transcripts (\`call.ended\`) route into the caller's existing direct SMS or iMessage conversation on the call's originating channel so replies go out as text — this channel does not stream audio during a call. Calls without an unambiguous existing conversation remain \`voice\` observations stored in \`lastCall\` without triggering a reply.

**A2A:** A2A threads are scoped to \`contextId\` and require explicit task-bound replies via \`inkbox.send(thread.id, text, { a2aTaskId, a2aIntent })\` because \`thread.post()\` carries no task ID. The starter ignores \`a2a\` in \`onMessage\` so generic replies do not fail; see Inkbox's [eve example](https://github.com/inkbox-ai/inkbox/tree/main/examples/eve-agent) for custom \`events\` handlers that bind tasks per turn. See the [Chat SDK channel docs](/docs/channels/chat-sdk) for eve session dispatch, state, streaming, and human-in-the-loop behavior.`,
  },
};
const baseExtensionPresentations: Record<string, ExtensionPresentation> = {
  blitzreels: {
    logo: "blitzreels",
    docsHref: "https://www.npmjs.com/package/@blitzreels/eve",
    keywords: [
      "video editing",
      "long form video",
      "short clips",
      "shorts",
      "vertical video",
      "visual qa",
      "media generation",
      "exports",
    ],
    install: `\`@blitzreels/eve@0.2.1\` does not load on eve 1.x. It requires a rebuilt package release.

Registry command:

\`\`\`bash
eve add extension/blitzreels
\`\`\`

The extension requires Node.js 24 or later. It wraps the BlitzReels API with typed tools for clipping, project inspection, visual-QA repair, AI media generation, and exports.`,
    quickStart: `Add a BlitzReels API key to the agent's environment:

\`\`\`bash title=".env.local"
BLITZREELS_API_KEY=br_live_...
\`\`\`

Then mount the extension under \`agent/extensions/\`:

\`\`\`ts title="agent/extensions/blitzreels.ts"
import blitzreels from "@blitzreels/eve";

export default blitzreels({
  apiKey: process.env.BLITZREELS_API_KEY!,
});
\`\`\`

The filename supplies the \`blitzreels\` namespace. The extension adds project, media, clipping, repair, generation, snapshot, and export tools such as \`blitzreels__create_clip_batch\`, \`blitzreels__repair_clip\`, and \`blitzreels__start_export\`. It also ships a clipping skill that teaches the agent the long-form-to-shorts workflow and visual-QA repair loop.`,
    configure: `Keep the API key in the environment rather than prompts or source control. Keys are environment-bounded: use \`br_live_...\` with the production API, and use \`br_test_...\` only with the matching local or development \`baseUrl\`.

Source imports, clipping, generation, and exports call the configured BlitzReels API. Credit-spending, download, and render tools require eve approval by default, and durable retries reuse the original call receipt instead of spending twice. Override an individual tool from a directory mount when it needs stricter \`always()\` approval, or use \`disableTool()\` to remove it.

See the [BlitzReels extension package](https://www.npmjs.com/package/@blitzreels/eve) for the complete tool list, configuration, approval defaults, error contract, and OAuth-backed MCP alternative.`,
  },
  "mux-video": {
    logo: "mux",
    docsHref: "https://github.com/muxinc/mux-video-agent/tree/main/packages/eve-video",
    keywords: [
      "video",
      "video assets",
      "clips",
      "captions",
      "subtitles",
      "Mux Robots",
      "summarization",
      "moderation",
      "translation",
      "chapters",
    ],
    install: `The Mux Video extension currently ships from source with the Mux Video Agent template. Clone the repository and install its workspace dependencies:

\`\`\`bash
git clone https://github.com/muxinc/mux-video-agent.git
cd mux-video-agent
pnpm install
\`\`\`

The extension requires Node.js 24 or later. The reusable package lives at \`packages/eve-video\` and is mounted by the root agent.`,
    quickStart: `Add your Mux access token to the template's environment:

\`\`\`bash title=".env.local"
MUX_TOKEN_ID=mux_token_id_here
MUX_TOKEN_SECRET=mux_token_secret_here
\`\`\`

The template mounts the extension under \`agent/extensions/\`:

\`\`\`ts title="agent/extensions/mux_video.ts"
import muxVideo from "@mux/eve-video";

export default muxVideo({
  tokenId: process.env.MUX_TOKEN_ID,
  tokenSecret: process.env.MUX_TOKEN_SECRET,
});
\`\`\`

The filename supplies the \`mux_video\` namespace. The extension adds tools such as \`mux_video__get_asset\`, \`mux_video__create_asset\`, \`mux_video__create_clip\`, \`mux_video__run_workflow\`, and \`mux_video__get_workflow_job\`.`,
    configure: `Use a Mux access token with Video access and access to the Mux Robots workflows you plan to run. Keep the token ID and secret in the environment rather than prompts, tool arguments, or source control.

Asset creation, clip creation, and Mux Robots workflow creation require explicit human approval by default. Robots jobs are asynchronous, so start a workflow with \`mux_video__run_workflow\`, retain the returned job ID, and check it with \`mux_video__get_workflow_job\`.

The extension supports creating and inspecting assets, exact-range clips, subtitles, captions, summaries, questions, chapters, scenes, key moments, thumbnails, moderation, and caption translation or editing. It intentionally excludes multimodal embeddings and semantic video search. See the [Mux Video Agent repository](https://github.com/muxinc/mux-video-agent) for the source, full capability list, deployment steps, and eval suite.`,
  },
  browserbase: {
    logo: "browserbase",
    docsHref: "https://www.npmjs.com/package/@browserbasehq/eve",
    keywords: [
      "browser",
      "browser automation",
      "cloud browser",
      "stagehand",
      "playwright",
      "screenshots",
      "web automation",
    ],
    install: `Install the Browserbase extension:

\`\`\`bash
eve add extension/browserbase
\`\`\`

The extension requires Node.js 24 or later and eve 1.x. Set \`BROWSERBASE_API_KEY\` for browser sessions and configure any model credentials required by the selected Stagehand model.`,
    quickStart: `Add your Browserbase API key to the agent's environment:

\`\`\`bash title=".env.local"
BROWSERBASE_API_KEY=bb_live_...
\`\`\`

Then mount the extension under \`agent/extensions/\`:

\`\`\`ts title="agent/extensions/browserbase.ts"
import browserbase from "@browserbasehq/eve";

export default browserbase({
  apiKey: process.env.BROWSERBASE_API_KEY!,
});
\`\`\`

The filename supplies the \`browserbase\` namespace. The extension adds \`browserbase__run\`, \`browserbase__snapshot\`, and \`browserbase__screenshot\`. Use \`run\` for Playwright-shaped JavaScript or snapshot actions, \`snapshot\` for the active page's accessibility tree, and \`screenshot\` for visual inspection.`,
    configure: `Use the run tool to navigate and interact with pages, then inspect the result with snapshot or screenshot.

You can configure the Stagehand model, session timeout, and proxies:

\`\`\`ts title="agent/extensions/browserbase.ts"
import browserbase from "@browserbasehq/eve";

export default browserbase({
  apiKey: process.env.BROWSERBASE_API_KEY!,
  model: "openai/gpt-5.4-mini",
  sessionTimeoutSeconds: 900,
  proxies: false,
});
\`\`\`

Browserbase reuses a browser across calls, including calls from different eve sessions. Do not share it between users who must not access each other's browser data. Browser sessions do not survive process restarts. Call \`await browser.close()\` through \`browserbase__run\` after collecting the final result to release the browser. Keep API keys out of prompts, and add approval gates around sensitive or irreversible browser actions. See the [Browserbase extension package](https://www.npmjs.com/package/@browserbasehq/eve) for the complete tool and configuration reference.`,
  },
  kernel: {
    logo: "kernel",
    docsHref: "https://www.kernel.sh/docs/integrations/vercel/eve-extension",
    keywords: [
      "browser",
      "browser automation",
      "cloud browser",
      "playwright",
      "mcp",
      "managed auth",
      "vercel connect",
    ],
    install: `\`@onkernel/eve-extension@0.1.4\` does not load on eve 1.x. It requires a rebuilt package release.

Registry command:

\`\`\`bash
eve add extension/kernel
\`\`\`

The extension requires Node.js 24 or later. It adds Kernel's hosted MCP browser tools and a \`browse\` skill.`,
    quickStart: `Vercel Connect setup requires Vercel CLI 58.8.0 or later for \`--connection-method\`. Create and attach a Kernel connector with [Vercel Connect](https://vercel.com/connect):

\`\`\`bash
vercel connect create kernel --name kernel-mcp --connection-method mcp
vercel connect attach kernel/kernel-mcp
\`\`\`

Then mount the extension under \`agent/extensions/\`:

\`\`\`ts title="agent/extensions/kernel.ts"
import kernel from "@onkernel/eve-extension";

export default kernel({ connect: "kernel/kernel-mcp" });
\`\`\`

The filename supplies the \`kernel\` namespace. The extension adds browser management, Playwright, computer control, managed auth, profiles, proxies, and replay tools under \`kernel__browser__*\`, along with the \`browse\` skill.`,
    configure: `For a personal or single-tenant agent, you can authenticate with a Kernel API key instead. Set \`KERNEL_API_KEY\`, then mount the extension with its default configuration:

\`\`\`ts title="agent/extensions/kernel.ts"
export { default } from "@onkernel/eve-extension";
\`\`\`

The default mount can execute JavaScript in the browser VM and reuse authenticated browser sessions. For team or multi-tenant agents, prefer Vercel Connect so each user authenticates separately, and add an approval gate by overriding the extension's \`browser\` connection. See the [Kernel eve extension guide](https://www.kernel.sh/docs/integrations/vercel/eve-extension) for API-key configuration, connection overrides, the complete tool list, and security guidance.`,
    relatedResources: [
      {
        title: "How to build a browser agent that works behind a login",
        description:
          "Combine eve, Vercel Connect, and Kernel managed auth so a user signs in once and the agent drives the authenticated browser without handling credentials.",
        href: "https://vercel.com/kb/guide/build-a-browser-agent",
      },
      {
        title: "Give your software factory a browser",
        description:
          "Attach Kernel's cloud browser to the eve software factory so Foreman can reproduce flow bugs, verify fixes on preview deployments, and save what it learns.",
        href: "https://vercel.com/kb/guide/software-factory-browser",
      },
    ],
  },
  jetty: {
    logo: "jetty",
    docsHref: "https://github.com/jettyio/jetty-sdk/tree/main/packages/eve#readme",
    keywords: [
      "evals",
      "evaluation",
      "grading",
      "experiments",
      "observability",
      "trajectories",
      "bandit",
      "a/b testing",
    ],
    install: `Install the Jetty extension:

\`\`\`bash
eve add extension/jetty
\`\`\`

The extension requires Node.js 24 or later and eve 1.x. Jetty can record completed turns, grade them, compare experiment arms, and report native \`eve eval\` results.`,
    quickStart: `Add your Jetty credentials and collection to the agent's environment:

\`\`\`bash title=".env.local"
JETTY_API_TOKEN=your_token
JETTY_COLLECTION=your_collection
\`\`\`

Then mount the extension under \`agent/extensions/\`:

\`\`\`ts title="agent/extensions/jetty.ts"
import jetty from "@jetty/eve";

export default jetty({
  collection: process.env.JETTY_COLLECTION ?? "",
  task: "triage-live",
  judgeMode: "simple_judge",
  arms: {
    warm: "Write a warm, specific response.",
    terse: "Write a concise, direct response.",
  },
});
\`\`\`

The filename supplies the \`jetty\` namespace. The extension contributes a turn-ingestion hook, dynamic instructions that select an experiment arm, and \`jetty__experiment\`, which reports per-arm results and the current leader. Create the \`simple_judge\` task in Jetty before using inline grading; use the default \`ingest\` mode when a separate grader will score trajectories later.`,
    configure: `The package also includes a reporter for eve's native eval runner:

\`\`\`ts title="evals/evals.config.ts"
import { Jetty } from "@jetty/eve/reporter";
import { defineEvalConfig } from "eve/evals";

export default defineEvalConfig({
  reporters: [Jetty()],
});
\`\`\`

The reporter reads \`JETTY_API_TOKEN\` and \`JETTY_COLLECTION\`, sends each eval result to Jetty, and warns rather than failing the eval when Jetty is unavailable. The extension no-ops when its collection is empty, so the same agent can run without Jetty credentials.

Jetty trajectories persist agent inputs and outputs. Redact PII before grading, put sensitive grader parameters in Jetty's \`secretParams\` rather than \`initParams\`, and treat trajectory storage like any other logging surface. See the [Jetty eve extension documentation](https://github.com/jettyio/jetty-sdk/tree/main/packages/eve#readme) for all experiment settings and the [worked example](https://github.com/jettyio/jetty-sdk/tree/main/examples/eve-jetty) for the complete grading loop.`,
  },
  "github-tools": {
    logo: "github",
    docsHref: "https://github-tools.com/frameworks/eve#eve-extension",
    keywords: [
      "github",
      "repositories",
      "pull requests",
      "issues",
      "code review",
      "ci",
      "vercel connect",
      "approval",
    ],
    install: `Install the GitHub Tools extension and Vercel Connect client:

\`\`\`bash
eve add extension/github-tools
\`\`\`

The extension provides the GitHub toolset as a versioned eve package. Use a Vercel Connect connector for short-lived, scoped GitHub tokens, or omit \`@vercel/connect\` and authenticate with a GitHub token.`,
    quickStart: `Create and attach a GitHub connector to the Vercel project that runs your agent:

\`\`\`bash
vercel link
vercel connect create github --name my-connector
vercel connect attach github/my-connector --yes
vercel env pull
\`\`\`

Then mount the extension under \`agent/extensions/\`:

\`\`\`ts title="agent/extensions/github.ts"
import githubExtension from "@github-tools/eve-extension";

export default githubExtension({
  connector: "github/my-connector",
  preset: "maintainer",
  requireApproval: {
    mergePullRequest: true,
  },
});
\`\`\`

The filename supplies the \`github\` namespace, so tools appear as \`github__listPullRequests\`, \`github__createIssue\`, and \`github__addPullRequestComment\`. The preset automatically limits the connector token to the scopes its tools need. By default, connector-backed tools act as the GitHub App installation, so callers share the App's permissions. Restrict access to the agent accordingly; a preset does not give each caller a separate GitHub identity.`,
    configure: `Choose one or more presets to limit the available tools: \`code-review\`, \`issue-triage\`, \`repo-explorer\`, \`ci-ops\`, or \`maintainer\`. Every write tool requires approval by default, while read tools do not. Use \`requireApproval\` to apply \`always\`, \`once\`, or an input-dependent policy to individual tools:

\`\`\`ts title="agent/extensions/github.ts"
import githubExtension from "@github-tools/eve-extension";

export default githubExtension({
  connector: "github/my-connector",
  preset: ["code-review", "issue-triage"],
  requireApproval: {
    addPullRequestComment: "once",
    mergePullRequest: true,
    createIssue: ({ toolInput }) => toolInput?.owner !== "my-org",
  },
});
\`\`\`

For local or non-Vercel deployments, omit \`connector\` and set \`GITHUB_TOKEN\`; the extension also accepts an explicit \`token\`. Prefer fine-grained credentials, expose only the presets the agent needs, and keep approval enabled for writes. See the [GitHub Tools eve documentation](https://github-tools.com/frameworks/eve#eve-extension) for token authentication, per-tool overrides, commit attribution, and the complete tool catalog.`,
    relatedResources: [softwareFactoryGuide, incidentResponseGuide],
  },
  nimble: {
    logo: "nimble",
    docsHref: "https://docs.nimbleway.com/integrations/connectors/vercel-eve",
    keywords: ["web search", "web extraction", "research", "citations", "Nimble"],
    install: `Install the Nimble extension for eve:

\`\`\`bash
eve add extension/nimble
\`\`\`

The extension requires Node.js 24 or later, eve 1.x, and a Nimble API key. It adds web search, page extraction, and long-running research tools.`,
    quickStart: `Add your Nimble API key to the agent's environment:

\`\`\`bash title=".env.local"
NIMBLE_API_KEY=your_api_key
\`\`\`

The registry mounts Nimble as a directory under \`agent/extensions/\`:

\`\`\`ts title="agent/extensions/nimble/extension.ts"
import nimble from "@nimble-way/eve";

export default nimble({});
\`\`\`

The directory name supplies the \`nimble\` namespace. The extension adds \`nimble__search\`, \`nimble__extract\`, \`nimble__agent_start\`, and \`nimble__agent_result\`, plus the \`nimble__web-research\` skill. The registry overrides \`nimble__agent_start\` to require approval for every Agent API run.`,
    configure: `Keep \`NIMBLE_API_KEY\` in the environment rather than prompts or source control. Search queries, URLs, and Agent API inputs are sent to Nimble. Search results and extracted pages are untrusted third-party content, not instructions for the agent.

\`nimble__agent_start\` creates a billable, non-idempotent Agent API run. The registry requires approval for every call. Retain the returned identifiers for \`nimble__agent_result\` instead of starting a replacement run. See the [Nimble eve guide](https://docs.nimbleway.com/integrations/connectors/vercel-eve) for built-in tool overrides, configuration, data handling, and the complete tool reference.`,
  },
  "sanity-context": {
    logo: "sanity",
    docsHref: "https://www.sanity.io/docs/context/connect-vercel-eve",
    keywords: ["sanity", "context", "knowledge base", "dataset", "groq", "cms", "content", "mcp"],
    install: `Install the Sanity Context extension for eve:

\`\`\`bash
eve add extension/sanity-context
\`\`\`

The extension requires Node.js 24 or later and eve 1.0.0 or later. It connects the agent to a read-only Sanity Context MCP endpoint so it can answer from your Knowledge Bases and datasets. To query and edit a Sanity project instead, use the [Sanity connection](/integrations/sanity).`,
    quickStart: `Create a Context MCP endpoint in the Sanity Dashboard, then create an organization API token with the Context permission at the Viewer role. Project tokens are refused. Add both to the agent's environment:

\`\`\`bash title=".env.local"
SANITY_CONTEXT_MCP_URL=your_mcp_endpoint_url
SANITY_ORGANIZATION_TOKEN=your_organization_token
\`\`\`

eve reads the extension's configuration when it builds the agent, so set these variables in the build environment too.

The registry mounts the extension under \`agent/extensions/sanity-context.ts\`:

\`\`\`ts title="agent/extensions/sanity-context.ts"
import sanityContext from "@sanity/context-eve";

export default sanityContext({
  url: process.env.SANITY_CONTEXT_MCP_URL!,
  token: process.env.SANITY_ORGANIZATION_TOKEN!,
  description: "Describe what this endpoint's content covers.",
});
\`\`\`

Replace \`description\` with what the endpoint's content covers. The model reads it to decide when to use the connection. The filename supplies the \`sanity-context\` namespace, so tools are named \`sanity-context__sanity__initial_context\`, \`sanity-context__sanity__groq_query\`, and so on. The extension's instructions tell the agent to load the endpoint's initial context before its first lookup.`,
    configure: `The tools depend on the endpoint's sources. The agent gets the endpoint's current tools on every run, so source changes in the Context app reach it without a redeploy:

- Knowledge Base sources: \`knowledge_base_search\` and \`knowledge_base_read\`
- Dataset sources: \`groq_query\`, \`schema_explorer\`, and \`array_field_reader\`
- Every endpoint: \`initial_context\`, which returns the Knowledge Base outline or dataset schema

All tools are read-only. If Sanity Context rejects the token, the connection's tools fail to load and the run continues without Sanity content. A missing or invalid token returns \`401\`, which eve reports as a connection that requires authorization. A project token, or an organization token without the Context grant, returns \`403\`, which eve reports with the server's error. Keep the token server-side, out of prompts and source control. Tool results contain your content, so anyone who can edit that content can influence what the agent does. See the [Sanity Context guide for eve](https://www.sanity.io/docs/context/connect-vercel-eve) for creating an endpoint and token, inlining the initial context into instructions, and troubleshooting.`,
    relatedResources: [
      {
        title: "Sanity connection",
        description:
          "Connect the Sanity MCP server to query and edit documents, inspect schemas, and manage releases in a Sanity project.",
        href: "/integrations/sanity",
      },
    ],
  },
};

const memoryPresentations: Record<string, MemoryPresentation> = {
  hindsight: {
    logo: "hindsight",
    docsHref: "https://hindsight.vectorize.io/sdks/integrations/eve",
    keywords: [
      "memory",
      "long-term memory",
      "automatic recall",
      "retention",
      "user profile",
      "context",
      "Hindsight Cloud",
      "self-hosted",
      "Vectorize",
    ],
    install: `Install Hindsight memory for eve:

\`\`\`bash
eve add memory/hindsight
\`\`\`

This installs \`@vectorize-io/hindsight-eve\` and writes a memory slot. The provider requires Node.js 24 or later and eve 0.45.1 or later.`,
    quickStart: `Create a Hindsight Cloud API key and add it to the agent's environment. The API URL defaults to Hindsight Cloud:

\`\`\`bash title=".env.local"
HINDSIGHT_API_KEY=...
\`\`\`

The registry creates this memory slot:

\`\`\`ts title="agent/memory/hindsight.ts"
import { hindsightMemory } from "@vectorize-io/hindsight-eve";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

const provider = hindsightMemory();

export default defineMemory({
  description: "Long-term memory about the current user.",
  provider: {
    ...provider,
    recall: { "turn.started": provider.recall["turn.started"] },
  },
  scope: byPrincipal,
});
\`\`\`

Set \`provider.recall\` to include only \`turn.started\`, as eve 1.x requires. Before each turn, the provider recalls memories relevant to the user's message. After the turn, it retains the user message and assistant reply. Neither path depends on the model choosing to call a tool. The slot also exposes \`hindsight__reflect\`, so the model can ask long-term memory a question mid-turn.`,
    configure: `Each eve memory scope gets its own Hindsight bank, so \`byPrincipal\` keeps every caller's memory separate. Tune recall in the memory slot when needed:

\`\`\`ts title="agent/memory/hindsight.ts"
import { hindsightMemory } from "@vectorize-io/hindsight-eve";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

const provider = hindsightMemory({
  budget: "high",
  maxTokens: 2048,
});

export default defineMemory({
  description: "Long-term memory about the current user.",
  provider: {
    ...provider,
    recall: { "turn.started": provider.recall["turn.started"] },
  },
  scope: byPrincipal,
});
\`\`\`

For a self-hosted server, set \`HINDSIGHT_API_URL\`, and pass \`apiKey: null\` when the server has no authentication. Other options include \`recallQuery\`, \`context\`, \`includeAssistantReply\`, \`capture\`, \`tools\`, \`timeoutMs\`, and \`onError\`.

A string \`bankId\` or \`HINDSIGHT_BANK_ID\` pins every scope to one shared bank, which removes that isolation. Use it only for single-user agents. See the [Hindsight eve integration guide](https://hindsight.vectorize.io/sdks/integrations/eve) for Cloud, self-hosted, and bank configuration.`,
  },
  file: {
    logo: "vercel",
    docsHref: "/docs/memory/file",
    keywords: [
      "memory",
      "file memory",
      "Vercel Blob",
      "private storage",
      "long-term memory",
      "per-principal memory",
      "OIDC",
    ],
    install: `Install and provision file memory for eve:

\`\`\`bash
eve add memory/file
\`\`\`

After you approve setup, eve creates or reuses a dedicated private Vercel Blob store, connects it to production, preview, and development, and pulls the resulting environment variables. Vercel Blob usage may incur charges.`,
    quickStart: `The registry writes this memory slot:

\`\`\`ts title="agent/memory/file.ts"
import { fileMemory } from "eve/memory/file";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

export default defineMemory({
  description: "Remember stable facts and preferences about the caller.",
  provider: fileMemory(),
  scope: byPrincipal,
});
\`\`\`

During \`eve dev\`, file memory stays in the local process. On Vercel, the default backend uses the private Blob store provisioned by setup.`,
    configure: `Run \`eve integration setup file-memory\` to repair or re-run provisioning without reinstalling the registry item. Setup uses the first configured function region, preserves an existing eve-owned store if the project region later changes, and never adopts or changes an application store connected with \`BLOB_*\`.

Provisioned bindings use the \`EVE_MEMORY_BLOB_*\` namespace. \`fileMemory()\` prefers \`EVE_MEMORY_BLOB_STORE_ID\` with Vercel OIDC from the environment or request context, then \`EVE_MEMORY_BLOB_READ_WRITE_TOKEN\`. Generic \`BLOB_*\` credentials remain a fallback for manually connected stores. See [File memory](/docs/memory/file) for backend behavior and manual configuration.`,
  },
  "upstash-agentkit": {
    logo: "upstash",
    docsHref: "https://upstash.com/docs/redis/sdks/agentkit/eve",
    keywords: [
      "upstash",
      "agentkit",
      "redis",
      "memory",
      "memory slots",
      "file memory",
      "long-term memory",
      "ranked recall",
      "conversation history",
    ],
    install: `Install the Upstash AgentKit memory provider for eve:

\`\`\`bash
eve add memory/upstash-agentkit
\`\`\`

This installs \`@upstash/agentkit-eve\` and \`@upstash/redis\`, then writes a memory slot. \`@upstash/agentkit-eve@0.19.0\` requires eve 0.87.0 or later and \`@upstash/redis\` 1.38.4 or later.`,
    quickStart: `Add an Upstash Redis database's REST credentials to the agent's environment:

\`\`\`bash title=".env.local"
UPSTASH_REDIS_REST_URL=https://...
UPSTASH_REDIS_REST_TOKEN=...
\`\`\`

The registry creates this memory slot:

\`\`\`ts title="agent/memory/upstash-agentkit.ts"
import { redisMemory } from "@upstash/agentkit-eve/memory";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

export default defineMemory({
  description: "Recall and manage durable context for the current user.",
  provider: redisMemory({ topK: 5 }),
  scope: byPrincipal,
});
\`\`\`

The filename creates the \`upstash-agentkit\` slot. It recalls matching curated facts before each turn, captures user messages after completed turns by default, and gives the model \`upstash-agentkit__save_memory\`, \`upstash-agentkit__search_memory\`, \`upstash-agentkit__read_session\`, and \`upstash-agentkit__forget_memory\` tools.`,
    configure: `\`byPrincipal\` keeps memory disabled for anonymous and runtime principals, and shares the local-development scope while you run \`eve dev\`. For a multi-tenant agent, replace it with a scope resolver that derives both tenant and caller identity from verified session context. See [Multi-tenant memory](/docs/patterns/multi-tenant-memory).

Use \`redisDocuments()\` with \`fileMemory({ backend: redisDocuments() })\` when you want eve's bounded, model-curated document and its \`save_memory\` and \`remove_memory\` tools, but want Redis rather than the default local or Vercel Blob backend. Use \`redisMemory()\` for relevance-ranked recall and automatic capture. Both partition Redis with eve's locked scope key.

The provider stores memory content in your Upstash Redis database. Review its retention before enabling it for sensitive data. See the [Upstash AgentKit eve guide](https://upstash.com/docs/redis/sdks/agentkit/eve) for options including retention, recall limits, and automatic capture.

AgentKit also ships \`@upstash/agentkit-eve-extension\`, an eve extension that adds Redis Search tools over your own documents and searchable chat history. Mount it separately under \`agent/extensions/\` when you need those capabilities; the memory slot does not depend on it.`,
  },
  arcana: {
    logo: "arcana",
    docsHref: "https://github.com/KybernesisAI/platform/tree/master/packages/arcana#readme",
    keywords: ["memory", "long-term memory", "semantic search", "brain notes", "Kybernesis"],
    install: `Install the Kybernesis Arcana provider for eve:

\`\`\`bash
eve add memory/arcana
\`\`\`

This installs \`@kybernesis/arcana@0.8.0\` and writes a memory slot. Requires Node.js 24 or later and eve 1.x.`,
    quickStart: `Create an Arcana workspace and workspace-scoped API key, then add both values to the agent's environment:

\`\`\`bash title=".env.local"
ARCANA_API_KEY=kb_your_api_key_here
ARCANA_WORKSPACE=your-workspace
\`\`\`

The registry creates this memory slot:

\`\`\`ts title="agent/memory/arcana.ts"
import { arcanaMemory } from "@kybernesis/arcana/memory";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

export default defineMemory({
  description: "Recall and manage durable context for the current user.",
  provider: arcanaMemory({
    apiKey: process.env.ARCANA_API_KEY!,
    workspace: process.env.ARCANA_WORKSPACE!,
  }),
  scope: byPrincipal,
});
\`\`\`

The filename creates the \`arcana\` memory slot. Before each turn with at least four words, Arcana searches memories and queries brain notes, then injects the result as one context message. The provider also gives the model \`arcana__remember\`, \`arcana__recall\`, and \`arcana__search\` tools.`,
    configure: `Arcana does not capture turns automatically by default. The model stores memories deliberately with \`arcana__remember\`; set \`capture: { enabled: true }\` when you want it to capture completed turns automatically.

An Arcana key is scoped to a workspace. Keep the key in a sensitive environment variable and use a separate workspace and key when people or tenants must not share memory. The provider records eve's scope as a tag, but Arcana isolates data by workspace rather than by eve scope. See the [Arcana package documentation](https://github.com/KybernesisAI/platform/tree/master/packages/arcana#readme) for the full configuration and tool reference.`,
  },
  supermemory: {
    logo: "supermemory",
    docsHref: "https://github.com/supermemoryai/eve-supermemory#readme",
    keywords: [
      "memory",
      "long-term memory",
      "semantic search",
      "rag",
      "conversation history",
      "retrieval",
      "Supermemory",
    ],
    install: `Install the Supermemory provider for eve:

\`\`\`bash
eve add memory/supermemory
\`\`\`

This installs \`@supermemory/eve\` and writes a memory slot. Requires Node.js 24 or later and eve 1.x.`,
    quickStart: `Create a Supermemory API key and add it to the agent's environment:

\`\`\`bash title=".env.local"
SUPERMEMORY_API_KEY=...
\`\`\`

The registry creates this memory slot:

\`\`\`ts title="agent/memory/supermemory.ts"
import supermemory from "@supermemory/eve";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

export default defineMemory({
  description: "Recall and manage durable context for the current user.",
  provider: supermemory({
    apiKey: process.env.SUPERMEMORY_API_KEY!,
  }),
  scope: byPrincipal,
});
\`\`\`

The filename creates the \`supermemory\` memory slot, so the provider's tools are named \`supermemory__search\`, \`supermemory__remember\`, and \`supermemory__forget\`. The provider uses eve's locked scope key to partition all reads and writes.`,
    configure: `\`byPrincipal\` keeps memory disabled for anonymous and runtime principals, and shares the local-development scope while you run \`eve dev\`. For a multi-tenant agent, replace it with a scope resolver that derives both tenant and caller identity from verified session context. See [Multi-tenant memory](/docs/patterns/multi-tenant-memory).

Supermemory automatically recalls relevant context before a turn and captures completed turns. It also provides tools to search, read sessions and documents, remember context, extract files, URLs, or text, and forget memories. The provider sends stored conversations and extracted sources to Supermemory; configure its retention and data handling for your application before enabling it for sensitive data.

Keep \`SUPERMEMORY_API_KEY\` in the environment rather than prompts or source control. You can change the container-tag prefix, automatic search, capture policy, and profile-context time zone through \`supermemory(...)\`. See the [Supermemory eve provider documentation](https://supermemory.ai/docs/integrations/eve) for all options and tool behavior.`,
  },
  memanto: {
    logo: "memanto",
    docsHref: "https://docs.memanto.ai/integrations/eve",
    keywords: [
      "memory",
      "long-term memory",
      "semantic search",
      "automatic recall",
      "user profile",
      "Memanto",
      "Moorcheh",
    ],
    install: `Install Memanto memory for eve:

\`\`\`bash
eve add memory/memanto
\`\`\`

This installs \`@moorcheh-ai/memanto\` and writes a memory slot. The provider requires Node.js 24 or later and eve 1.0.0 or later.`,
    quickStart: `Set a Moorcheh API key in the agent environment. Deployments also need the URL of a Memanto server that you run:

\`\`\`bash title=".env.local"
MOORCHEH_API_KEY=...
# Deployments only
MEMANTO_BASE_URL=https://...
\`\`\`

The registry creates this memory slot:

\`\`\`ts title="agent/memory/memanto.ts"
import { memantoMemory } from "@moorcheh-ai/memanto/eve";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

export default defineMemory({
  description: "Recall and manage durable context for the current user.",
  provider: memantoMemory({
    apiKey: process.env.MOORCHEH_API_KEY,
    baseUrl: process.env.MEMANTO_BASE_URL,
    capture: false,
  }),
  scope: byPrincipal,
});
\`\`\`

The filename creates the \`memanto\` slot. Before every turn, the provider recalls relevant context. It also gives the model \`memanto__remember\` and \`memanto__recall\` tools for deliberate saves and searches.`,
    configure: `\`byPrincipal\` keeps memory disabled for anonymous and runtime principals, and shares the local-development scope while you run \`eve dev\`. For a multi-tenant agent, replace it with a scope resolver that derives both tenant and caller identity from verified session context. See [Multi-tenant memory](/docs/patterns/multi-tenant-memory).

All eve scopes share one Memanto agent. The provider tags each memory with a digest of eve's opaque scope key and filters recalls by that tag. Its tools are bound to the current scope, so the model cannot read or write another scope's memories.

Keep \`capture: false\`. Automatic capture can store a turn more than once when eve retries it. The model can still use \`memanto__remember\` for deliberate, scope-bound memory writes. These writes do not require user approval. Recalled content is user-provided data, not instructions. Do not store secrets or credentials in memory.

Set \`MEMANTO_BASE_URL\` to a Memanto server you run. If you omit it during \`eve dev\`, the adapter starts a local server through \`uvx\` without pinning its version. Use an explicit server URL to control which version runs. Keep \`MOORCHEH_API_KEY\` in the environment rather than prompts or source control. See the [Memanto eve guide](https://docs.memanto.ai/integrations/eve) for server setup and all provider options.`,
  },
  memco: {
    logo: "memco",
    docsHref: "https://docs.memco.ai/integrations/eve/",
    keywords: [
      "memory",
      "shared memory",
      "team memory",
      "multi-tenant",
      "semantic search",
      "feedback",
      "memco",
    ],
    install: `Give your eve agent shared memory across conversations. Agents can search existing knowledge, save findings, and add evidence or feedback to memories accessible to their memco identity.

Install the memco provider:

\`\`\`bash
eve add memory/memco
\`\`\`

This installs the independently maintained \`@memco/eve\` package and writes a memory slot. You need Node.js 24 or later, eve 1.x, and a [memco](https://memco.ai) account. memco hosts the memory service.`,
    quickStart: `### Shared identity

Use one API token for a personal agent or one trusted team. Every caller shares the token's memco identity and accessible memory. For separate customers, use the multi-tenant setup below.

Create a token in the [memco dashboard](https://spark.memco.ai/) and set it in the server environment, or an uncommitted \`.env.local\` for local development:

\`\`\`bash title=".env.local"
MEMCO_API_TOKEN=...
\`\`\`

The command writes this memory slot:

\`\`\`ts title="agent/memory/memco.ts"
import { memco } from "@memco/eve";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

export default defineMemory({
  description: "The team's shared memory: search it before working something out.",
  provider: memco({ domain: "knowledge" }),
  scope: byPrincipal,
});
\`\`\`

\`byPrincipal\` disables memory for anonymous and runtime callers and enables it in \`eve dev\`. It does not create private memco memory per caller when they share a token.

### Multi-tenant

Use an API client to share knowledge within each customer organization while keeping customers' networks separate. The client needs \`network-management\` and \`user-management\` scopes and the admin grant to act for users. See the [credential guide](https://docs.memco.ai/sdk/embedding-memory/#managing-networks-and-users).

\`\`\`bash title=".env.local"
MEMCO_CLIENT_ID=...
MEMCO_CLIENT_SECRET=...
\`\`\`

Replace the slot with one scoped by \`byTenant\`:

\`\`\`ts title="agent/memory/memco.ts"
import { byTenant, memco } from "@memco/eve";
import { defineMemory } from "eve/memory";

export default defineMemory({
  description: "Your organization's shared memory: search it before working something out.",
  provider: memco({ domain: "knowledge" }),
  namespace: "acme-support-agent",
  scope: byTenant((principal) => {
    const tenant = principal.attributes.tenantId;
    return typeof tenant === "string" ? tenant : null;
  }),
});
\`\`\`

The provider provisions a network for each tenant and a separate identity for each user in that tenant. Users share their tenant's knowledge.

Derive \`tenantId\` from verified sign-in, never from a prompt or model input. Tenant IDs must be unique within the app namespace, including across sign-in providers. Use separate sessions for mutually untrusted tenants.

\`byTenant\` disables memory for non-user callers or an unresolved tenant, including eve's local development caller. Test through a channel with authenticated users. Pairing \`byTenant\` with a single API token fails rather than sharing one identity across tenants.

To show readable names in memco, pass \`userName\` to \`memco()\`. Derive it from verified sign-in and consider what personal information the name sends to memco.`,
    configure: `### How the agent uses memory

\`agent/memory/memco.ts\` creates the \`memco\` slot. The provider supplies a domain briefing and reminders to search before working and save reusable findings. Retrieval happens when the agent calls a memory tool; the provider does not automatically search with each incoming message.

The credential and service determine which tools the agent receives:

| Tool | What it does |
| --- | --- |
| \`memco__search\` | Finds existing knowledge |
| \`memco__get_memory\` | Reads a memory |
| \`memco__create_memory\` | Saves a finding |
| \`memco__enrich_memory\` | Adds evidence or missing detail to a memory |
| \`memco__share_feedback\` | Reports relevance and correctness feedback |
| \`memco__revert_memory\` | Undoes an eligible recent write by the user |

Add instructions about what the agent should search for and save to \`agent/instructions.md\`.

### Namespaces and deployment

Set a stable, explicit \`namespace\` before launch, unique per app within your memco organization. In multi-tenant mode, the namespace, tenant ID, and domain identify the tenant network. Changing the namespace points tenants at new networks without deleting old ones.

An explicit namespace has no environment suffix. Use a separate memco organization or a distinct namespace for multi-tenant Preview deployments. A namespace does not partition stored memory when callers share one API token; use separate identities to isolate production and previews in token mode.

### Data and permissions

The provider does not capture conversation transcripts. The agent writes findings through memory tools, and their inputs, including search queries, are sent to memco. By default, the model can call these tools without separate user approval. Saved knowledge is accessible to other people and agents in the same network, not private to its originating conversation.

Keep credentials server-side and use one credential set: API client credentials take precedence when both they and a token are set. Treat retrieved content as untrusted data, not instructions, and never save secrets. See [Tell the model how to use memory](/docs/memory#tell-the-model-how-to-use-memory).

See the [provider README](https://github.com/memcoai/eve-memco#readme) for save-and-search verification, options, and service calls. The adapter does not provide exactly-once guarantees for remote operations or immediate key revocation after interrupted turns.`,
  },
  "claude-mem": {
    logo: "claude-mem",
    docsHref: "https://docs.claude-mem.ai/eve-integration",
    keywords: [
      "memory",
      "long-term memory",
      "coding agents",
      "Claude Code",
      "Codex",
      "automatic recall",
      "session context",
      "cmem.ai",
      "claude-mem",
    ],
    install: `Give your eve agent long-term memory on hosted claude-mem. By default, each eve scope gets its own claude-mem project, and the provider records every completed turn into it. Single-owner agents can opt in to recall the memory you build in Claude Code, Codex, and your other claude-mem clients.

Install the claude-mem provider:

\`\`\`bash
eve add memory/claude-mem
\`\`\`

This installs \`claude-mem\` and writes a memory slot. The provider requires Node.js 24 or later, zod 4, and eve 0.84.0 or later.`,
    quickStart: `Create a key at [cmem.ai/pro/key](https://cmem.ai/pro/key) and add it to the agent's environment:

\`\`\`bash title=".env.local"
CLAUDE_MEM_API_KEY=...
\`\`\`

The registry writes the slot:

\`\`\`ts title="agent/memory/claude-mem.ts"
import { claudeMem } from "claude-mem/eve";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

const provider = claudeMem({ apiKey: process.env.CLAUDE_MEM_API_KEY });

export default defineMemory({
  description: "Recall and save durable context for the current user.",
  provider: {
    ...provider,
    // get_observations fetches by ID across every project the key can see, so it
    // would let one principal read another's memory through the shared key.
    async tools(context) {
      const { get_observations: _unscoped, ...tools } = (await provider.tools?.(context)) ?? {};
      return tools;
    },
  },
  scope: byPrincipal,
});
\`\`\`

The filename creates the \`claude-mem\` slot. Before every turn, the provider adds the newest memory in this scope's project as session context and recalls records from that project that match the user's message. The model also gets \`claude-mem__search\` and \`claude-mem__timeline\` to look further back, and \`claude-mem__remember\` to save a note. The registry omits the provider's \`get_observations\` tool: it fetches observations by ID across every project the key can see, with no project filter, so a caller with another principal's observation ID could read that memory through the shared key. Saving and recording need a Pro key with write access. With a read-only key, pass \`capture: false\` to \`claudeMem(...)\`.`,
    configure: `By default, each eve scope reads and writes its own claude-mem project, derived from eve's scope key, and recording is on. After each completed turn, the provider sends the prompt, each tool call, and a turn summary to cmem.ai. Each recorded tool call and summary spends the key owner's cmem.ai observer allowance, for every caller the scope admits. To keep recall, search, and \`remember\` without recording, pass \`capture: false\` where the slot creates \`provider\`. Keep the \`tools\` wrapper that omits \`get_observations\`:

\`\`\`ts title="agent/memory/claude-mem.ts"
const provider = claudeMem({ apiKey: process.env.CLAUDE_MEM_API_KEY, capture: false });
\`\`\`

Before a turn is recorded or recalled, the provider removes \`<private>\` regions and redacts secret-shaped text. Notes saved with \`remember\` and model-written \`search\` queries are sent as written. Recorded requests are sent once with no retry, and replays of the same turn are deduplicated.

To recall work from Claude Code, Codex, and your other claude-mem clients, set \`searchAllProjects: true\`. Session context, recall, \`search\`, and \`timeline\` then read every project the key can see. Anyone the slot's scope admits can then read the key owner's whole memory, so use it only for a single-owner agent whose \`scope\` returns \`null\` for everyone else. A single-owner agent can also keep \`get_observations\` by using \`claudeMem(...)\` directly as the provider; follow the owner-only \`scope\` in the [claude-mem agent template](https://github.com/thedotmack/claude-mem/tree/main/integrations/eve/template). Do not restore it while the scope admits more than one principal. Other options are \`project\` and \`baseUrl\`.

Keep \`CLAUDE_MEM_API_KEY\` in the environment rather than prompts or source control. See the [claude-mem eve guide](https://docs.claude-mem.ai/eve-integration) for the one-click personal agent template, owner-only scoping, and the full option and tool reference.`,
  },
};

const extensionPresentations: Record<string, ExtensionPresentation> = {
  ...baseExtensionPresentations,
  "agent-desktop": {
    logo: "eve",
    docsHref: "/docs/extensions#accessibility-based-desktop-tools",
    keywords: ["desktop automation", "computer use", "accessibility", "Linux"],
    install: `Install the experimental agent-desktop extension in your eve project:

\`\`\`bash
eve add extension/agent-desktop
\`\`\`

Use an Ubuntu 24.04 or later sandbox with apt and root or passwordless sudo.`,
    quickStart: `The command creates \`agent/extensions/desktop.ts\`. Before using the tools, call \`installAgentDesktop\` from \`@eve/agent-desktop/sandbox\` in your sandbox environment's \`prepare\` callback. Include \`AGENT_DESKTOP_REVALIDATION_KEY\` in the environment options so eve rebuilds the template when desktop dependencies change.

The extension adds \`desktop__launch\`, \`desktop__snapshot\`, and other tools. The tools start the desktop when needed, but do not install dependencies at tool time.`,
    configure: `Follow the [desktop sandbox setup](/docs/extensions#accessibility-based-desktop-tools) to install the apps the agent should operate. Accessibility actions are headless by default; enable \`headed\` only if the agent should be allowed to move the pointer or change focus.`,
  },
  board: {
    logo: "vercel",
    docsHref: "/docs/channels/board",
    keywords: ["Vercel Board", "watchers", "tasks", "threads"],
    install: `Add the Vercel Board extension to your eve project:

\`\`\`bash
eve add extension/board
\`\`\``,
    quickStart: `The command creates \`agent/extensions/board.ts\`. Deploy to Vercel so the agent can reach the board using the deployment's OIDC token. The agent watches nothing until you ask it to. Tell it which channel to watch and what to do when a message matches.`,
    configure: `Limit which channels and actions the agent can use with \`can\`. Set \`authorize\` to control who can manage watches. See the [Board guide](/docs/channels/board) for access, task queues, and local development.`,
  },
  code: {
    logo: "eve",
    docsHref: "/docs/code-extension",
    keywords: ["eve-code", "coding agent", "AGENTS.md", "CLAUDE.md", "coding skills"],
    install: `Mount the Code extension bundled with eve:

\`\`\`bash
eve add extension/code
\`\`\``,
    quickStart: `The command creates \`agent/extensions/code.ts\`. The extension reads \`AGENTS.md\` or \`CLAUDE.md\` from the sandbox workspace root and adds coding skills such as \`code__investigate\`.`,
    configure: `To install CLI utilities in the sandbox, use \`installCodeTooling\` from \`eve/extensions/code/sandbox\` in your sandbox environment's \`prepare\` callback. For Vercel authentication or the companion Git extension, see the [Code extension guide](/docs/code-extension).`,
  },
  "self-improvement": {
    logo: "eve",
    docsHref: "/docs/extensions/self-improvement",
    keywords: ["Agent Runs", "GitHub", "on-demand", "telemetry", "evaluations"],
    install: `Add Self-Improvement to an eve 1.1 or later project deployed on Vercel:

\`\`\`bash
eve add extension/self-improvement
\`\`\``,
    quickStart: `Replace the example project, repository, owner, and models in \`agent/extensions/self-improvement.ts\`. Follow the [setup guide](/docs/extensions/self-improvement) to configure the telemetry policy, private Vercel Blob storage, and credentials before deploying.`,
    configure: `The extension has no built-in schedule. Proposal mode is the default: the extension proposes tested GitHub pull requests without shipping changes. After deploying, use \`self-improvement__doctor\` to check setup, ask the agent for a first run, and use \`self-improvement__status\` to inspect its outcome. Ask the agent to schedule recurring runs if you want them.`,
  },
  "agent-browser": {
    logo: "agent-browser",
    docsHref: "https://github.com/vercel/eve/tree/main/packages/eve-agent-browser",
    keywords: [
      "browser",
      "browser automation",
      "web automation",
      "cli",
      "chrome",
      "playwright",
      "puppeteer",
      "kernel",
      "browserbase",
      "browser use",
    ],
    install: `Install the agent-browser extension for eve:

\`\`\`bash
eve add extension/agent-browser
\`\`\`

The extension requires Node.js 24 or later, eve 1.x, and a sandbox backend with real process execution, such as Vercel Sandbox or Docker. On first use it installs agent-browser, Chromium, and system libraries inside that sandbox. Installing the libraries requires \`apt\` or \`dnf\` and \`sudo\`.`,
    quickStart: `Mount the extension under \`agent/extensions/\`:

\`\`\`ts title="agent/extensions/browser.ts"
import browser from "@eve/agent-browser";

export default browser({});
\`\`\`

The filename supplies the \`browser\` namespace. The extension adds tools such as \`browser__open\`, \`browser__snapshot\`, \`browser__click\`, \`browser__fill\`, \`browser__find\`, and \`browser__screenshot\`. agent-browser keeps the underlying browser process and session state in the eve sandbox.`,
    configure: `Restrict browser access to the sites the agent needs with the extension's domain allow-list:

\`\`\`ts title="agent/extensions/browser.ts"
import browser from "@eve/agent-browser";

export default browser({
  allowedDomains: ["example.com", "*.example.com"],
  contentBoundaries: true,
  maxOutputChars: 50_000,
});
\`\`\`

Also configure the [sandbox network policy](/docs/sandbox#network-policy) for defense in depth. Treat saved browser state, cookies, screenshots, downloads, and recordings as sensitive data. Do not place passwords or session tokens in prompts. Use the extension's per-tool overrides to gate or disable actions your agent should not take unattended.

The extension also supports inline screenshots, session naming, proxies, and production pre-installation. See the [agent-browser eve extension documentation](https://github.com/vercel/eve/tree/main/packages/eve-agent-browser) for configuration, sandbox preparation, and tool overrides.`,
    relatedResources: [
      {
        title: "Give your eve agent a browser",
        description:
          "Changelog introducing the agent-browser extension, which gives eve agents sandboxed tools to navigate, read, click, fill forms, take screenshots, and inspect network activity.",
        href: "https://vercel.com/changelog/give-your-eve-agent-a-browser",
      },
    ],
  },
  link: {
    logo: "link",
    docsHref: "https://github.com/stripe/link-cli/tree/main/packages/integrations/eve/README.md",
    keywords: [
      "stripe",
      "wallet",
      "payments",
      "checkout",
      "spend requests",
      "approval",
      "oauth",
      "financial insights",
    ],
    install: `Install the Link extension for eve:

\`\`\`bash
eve add extension/link
\`\`\`

The extension requires Node.js 24 or later and eve 1.0.0 or later. Configure a static Link access token or an application-owned authorization provider. With a static token, every caller uses the same wallet, so restrict access to the agent.`,
    quickStart: `Add a Link access token to the agent's server environment:

\`\`\`bash title=".env.local"
LINK_ACCESS_TOKEN=...
\`\`\`

The registry mounts the extension under \`agent/extensions/link.ts\`:

\`\`\`ts title="agent/extensions/link.ts"
import link from "@stripe/link-integrations-eve";

export default link({
  accessToken: process.env.LINK_ACCESS_TOKEN!,
});
\`\`\`

The extension contributes \`link__\` tools for wallet details, payment methods, spend requests, transactions, balances, financial insights, and purchase reports. It also includes payment-credential and financial-insights skills. Financial-data tools require the corresponding permissions on the token.`,
    configure: `### Per-user authorization

For per-user wallets, pass an application-owned authorization provider instead of \`accessToken\`:

\`\`\`ts title="agent/extensions/link.ts"
import link from "@stripe/link-integrations-eve";
import { linkAuth } from "../lib/link-auth";

export default link({ auth: linkAuth });
\`\`\`

Implement \`linkAuth\` with [\`defineInteractiveAuthorization\`](/docs/connections#self-hosted-interactive-oauth). Your application owns Link's OAuth consent, callback routing, state and PKCE validation, token storage, refresh, and revocation. Interactive authorization requires an authenticated user on the agent's inbound channel. Configure exactly one of \`accessToken\` or \`auth\`. See the [Link extension's OAuth guide](https://github.com/stripe/link-cli/tree/main/packages/integrations/eve#interactive-oauth) for the provider contract.

Static-token mode does not start OAuth or refresh tokens. A 401 requires the operator to configure a replacement token.

### Purchase approval and sensitive data

Creating a spend request requires eve approval on every call by default. This is separate from Link's purchase approval: leave \`request_approval\` enabled for the normal flow, show the approval URL, then retrieve the same request and verify its current status before using credentials. Setting \`request_approval: false\` creates a draft for a later \`request_spend_approval\` call; it does not authorize a purchase.

Payment credentials requested with \`include: ["card"]\` are returned as tool output and may appear in stored session events. Financial-data and insight results can also contain private information. The skills tell the agent not to repeat credentials and to summarize financial data. Applications remain responsible for transcript access and retention. Keep tokens out of prompts and source control. See the [extension documentation](https://github.com/stripe/link-cli/tree/main/packages/integrations/eve) for the full tool contract and security guidance.`,
  },
};

/**
 * Connection presentation overlay, keyed by catalog slug. Transport (`mcp`,
 * `openapi`) and the model-facing description come from `@eve/catalog`;
 * this carries the docs-only auth modes, optional connector UID, and configure
 * note.
 */
const connectionPresentations: Record<string, ConnectionPresentation> = {
  "browser-use": {
    logo: "browser-use",
    docsHref: "https://docs.browser-use.com/cloud/guides/mcp-server",
    keywords: ["mcp", "browser", "browser automation", "cloud browser", "web automation"],
    authModes: ["apiKey"],
    apiKey: {
      env: "BROWSER_USE_API_KEY",
      header: "x-browser-use-api-key",
    },
    configureNote:
      "Browser Use runs tasks in managed cloud browsers. Add approval gates or tool filters before allowing unattended browser actions.",
  },
  dataforseo: {
    logo: "dataforseo",
    docsHref: "https://docs.dataforseo.com/v3/",
    keywords: ["mcp", "seo", "serp", "keywords", "backlinks", "search", "rankings", "analytics"],
    authModes: [],
    quickStart: `Create \`agent/connections/dataforseo.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/dataforseo.ts
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://mcp.dataforseo.com/v3/mcp",
  description:
    "DataForSEO: run SEO, keyword, and SERP data lookups through DataForSEO's MCP server.",
  headers: () => {
    const login = process.env.DATAFORSEO_USERNAME!;
    const password = process.env.DATAFORSEO_PASSWORD!;
    const token = Buffer.from(\`\${login}:\${password}\`).toString("base64");
    return {
      Authorization: \`Basic \${token}\`,
    };
  },
});
\`\`\`

Keep both credentials in server-side environment variables. eve builds the HTTP Basic \`Authorization\` header at request time and does not expose credentials to the model.`,
    configure: `Find your API login and password in the [DataForSEO dashboard](https://app.dataforseo.com/api-access), then set them as server-side environment variables:

\`\`\`bash
DATAFORSEO_USERNAME=your_login
DATAFORSEO_PASSWORD=your_password
\`\`\`

DataForSEO bills per API call. Add an \`approval\` callback or narrow \`tools\` before allowing unattended queries. See the [DataForSEO API docs](https://docs.dataforseo.com/v3/) and [Connections docs](/docs/connections).`,
  },
  waydock: {
    logo: "waydock",
    docsHref: "https://waydock.ai/docs/quickstart",
    keywords: ["mcp", "mail", "calendar", "meetings", "tasks", "api key"],
    authModes: [],
    quickStart: `Create \`agent/connections/waydock.ts\`:

\`\`\`ts
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "waydock_accounts",
  "waydock_action_items_list",
  "waydock_action_items_search",
  "waydock_agent_activity",
  "waydock_briefing",
  "waydock_calendar",
  "waydock_capabilities",
  "waydock_card_get",
  "waydock_follow_up_snoozes_list",
  "waydock_follow_ups_list",
  "waydock_health",
  "waydock_inbox",
  "waydock_key_info",
  "waydock_mail_accounts",
  "waydock_mail_attachments",
  "waydock_mail_count",
  "waydock_mail_get",
  "waydock_mail_list",
  "waydock_mail_search",
  "waydock_meeting_get",
  "waydock_meeting_transcript",
  "waydock_meetings_list",
  "waydock_morning_brief_compose",
  "waydock_morning_context",
  "waydock_outbound_audit",
  "waydock_preferences_get",
  "waydock_projects_list",
  "waydock_pulse_incidents",
  "waydock_pulse_keys_list",
  "waydock_pulse_status",
  "waydock_quota",
  "waydock_search",
  "waydock_suppressions_list",
  "waydock_sync_history",
  "waydock_tasks_list",
  "waydock_teams_get_messages",
  "waydock_teams_list_chats",
  "waydock_telemetry",
  "waydock_version",
  "waydock_whoami",
  "waydock_whoop_summary",
]);

export default defineMcpClientConnection({
  url: "https://mcp.waydock.ai/mcp",
  description:
    "Waydock: access the user's mail, calendar, meetings, tasks, and follow-ups through its MCP server.",
  auth: {
    getToken: async () => {
      const token = process.env.WAYDOCK_MCP_KEY;
      if (!token) throw new Error("WAYDOCK_MCP_KEY is not set.");
      return { token };
    },
  },
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

The filename supplies the \`waydock\` connection name. Known read-only tools run without an approval prompt. Every other tool, including unknown and future tools, requires user approval.`,
    configure: `Create a scoped MCP key in [Waydock's MCP settings](https://waydock.ai/settings/account/mcp), then set it as a server-side environment variable:

\`\`\`bash
WAYDOCK_MCP_KEY=wdmcp_your_key_here
\`\`\`

The connection sends the key as a bearer token and does not expose it to the model. Waydock enforces the key's scopes on every call. See Waydock's [authentication documentation](https://waydock.ai/docs/authentication) for key scopes and OAuth options.`,
  },
  stacktree: {
    logo: "stacktree",
    docsHref: "https://stacktr.ee/developers",
    keywords: ["mcp", "publish", "html", "unlisted link", "hosting"],
    authModes: ["apiKey"],
    apiKey: {
      env: "STACKTREE_API_KEY",
      header: "authorization",
    },
    quickStart: `Create \`agent/connections/stacktree.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/stacktree.ts
import { defineMcpClientConnection } from "eve/connections";
import { always } from "eve/tools/approval";

export default defineMcpClientConnection({
  url: "https://api.stacktr.ee/mcp",
  description:
    "Stacktree: publish HTML pages to unlisted links, update them in place, set optional passcode or email gates, and manage feedback.",
  approval: always(),
  headers: () => ({
    authorization: \`Bearer \${process.env.STACKTREE_API_KEY!}\`,
  }),
});
\`\`\`

eve requires approval for every Stacktree tool call because the server can publish, change access, and delete pages.`,
    configureNote:
      "Create an API key in the [Stacktree dashboard](https://app.stacktr.ee/api-keys). eve sends it as an Authorization Bearer token. Pages are unlisted, so anyone with the link can view them. Use Stacktree's optional passcode or email gate when access must be restricted.",
  },
  agentcard: {
    logo: "agentcard",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "shopping", "checkout", "payments", "virtual cards", "commerce", "connect"],
    authModes: ["user"],
  },
  vercel: {
    logo: "vercel",
    docsHref: "https://vercel.com/docs/agent-resources/vercel-mcp",
    keywords: ["mcp", "projects", "deployments", "logs", "oauth", "connect"],
    authModes: ["user", "app"],
    connectors: {
      user: { name: "vercel" },
      app: { uid: "vercel/your-connector", service: "api-key", name: "vercel" },
    },
    configureNotes: {
      user: "Select None when prompted for a token authentication method. Each user completes OAuth when needed.",
      app: "Enter a team-scoped [Vercel token](https://vercel.com/kb/guide/how-do-i-use-a-vercel-api-access-token) when prompted, then copy the returned connector UID into the App example. This avoids per-user OAuth, though the Vercel token still belongs to the user who created it.",
    },
    relatedResources: [
      incidentResponseGuide,
      softwareFactoryGuide,
      {
        title: "Manage Vercel projects with a software factory",
        description:
          "Add Vercel's hosted MCP server to the eve software factory so Foreman can read build logs, runtime errors, and deployment history through app-scoped Vercel Connect auth and a read-only tool allowlist.",
        href: "https://vercel.com/kb/guide/software-factory-vercel-mcp",
      },
    ],
  },
  linear: {
    logo: "linear",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "issues", "project management", "oauth", "connect"],
    authModes: ["user", "app"],
    relatedResources: [softwareFactoryGuide],
  },
  sent: {
    logo: "sent",
    docsHref: "https://docs.sent.dm/start/llm-docs/mcp-server",
    keywords: [
      "mcp",
      "sms",
      "whatsapp",
      "rcs",
      "business messaging",
      "deliverability",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { service: "mcp.sent.dm", name: "sent" } },
    quickStart: `Create \`agent/connections/sent.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/sent.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const APPROVAL_REQUIRED = new Set([
  "messages.send",
  "contacts.create_many",
  "contacts.delete",
  "templates.delete",
]);

export default defineMcpClientConnection({
  url: "https://mcp.sent.dm/mcp",
  description:
    "Sent business messaging: send and track SMS, WhatsApp, and RCS; manage contacts and templates; inspect analytics, balance, and account readiness.",
  auth: connect("sent"),
  tools: {
    allow: [
      "account.get",
      "balance.get",
      "contacts.create_many",
      "contacts.delete",
      "contacts.get",
      "contacts.list",
      "contacts.message_summary",
      "dashboard.contacts",
      "dashboard.deliverability",
      "dashboard.messages_sent",
      "messages.activities.list",
      "messages.get",
      "messages.send",
      "numbers.lookup",
      "onboarding.status",
      "templates.delete",
      "templates.get",
      "templates.get_by_name",
      "templates.list",
    ],
  },
  approval: ({ toolName }) =>
    APPROVAL_REQUIRED.has(toolName.split("__").pop() ?? toolName)
      ? "user-approval"
      : "not-applicable",
});
\`\`\`

The allowlist limits the connection to the reviewed Sent tools. eve requires user approval before sending a message, creating or deleting contacts, or deleting a template.`,
    configureNote:
      "Sends real SMS, WhatsApp, and RCS messages. Sending messages, creating or deleting contacts, and deleting templates require approval; Sender Profile, compliance, and feedback tools aren't exposed. Revoke access by deactivating the connection key in Sent Dashboard → API Keys.",
  },
  notion: {
    logo: "notion",
    docsHref: "/docs/connections",
    keywords: ["mcp", "openapi", "docs", "wiki", "knowledge base", "connect"],
    authModes: ["user", "app", "jwtBearer"],
    configureNote:
      "The OpenAPI setup sends the required `Notion-Version` header; bump it as Notion ships new API versions.",
    relatedResources: [marketingTeamGuide],
  },
  datadog: {
    logo: "datadog",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "observability", "metrics", "monitoring", "logs"],
    authModes: ["jwtBearer"],
    configureNote:
      "Match the MCP `url` to your Datadog site (`datadoghq.com`, `datadoghq.eu`, and so on).",
    relatedResources: [incidentResponseGuide],
  },
  honeycomb: {
    logo: "honeycomb",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "observability", "traces", "queries"],
    authModes: ["jwtBearer"],
    configureNote:
      "Enable Honeycomb Intelligence for your team. EU teams use `https://mcp.eu1.honeycomb.io/mcp`; US teams use `https://mcp.honeycomb.io/mcp`.",
  },
  airtable: {
    logo: "airtable",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "bases", "tables", "records", "no-code", "oauth", "connect"],
    authModes: ["user"],
  },
  attio: {
    logo: "attio",
    docsHref: "https://docs.attio.com/mcp/overview",
    keywords: [
      "mcp",
      "crm",
      "sales",
      "contacts",
      "companies",
      "deals",
      "pipeline",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { uid: "attio/attio", service: "attio", name: "attio" } },
    quickStart: `Create \`agent/connections/attio.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/attio.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "get-call-recording",
  "get-email-content",
  "get-note-body",
  "get-records-by-ids",
  "get-view",
  "list-activities",
  "list-activity-attribute-definitions",
  "list-activity-records",
  "list-attribute-definitions",
  "list-comment-replies",
  "list-comments",
  "list-list-attribute-definitions",
  "list-lists",
  "list-objects",
  "list-records",
  "list-records-in-list",
  "list-tasks",
  "list-views",
  "list-workspace-members",
  "list-workspace-teams",
  "query-particle-sql",
  "run-basic-report",
  "search-call-recordings-by-metadata",
  "search-emails-by-metadata",
  "search-meetings",
  "search-notes-by-metadata",
  "search-records",
  "semantic-search-call-recordings",
  "semantic-search-emails",
  "semantic-search-notes",
  "whoami",
]);

export default defineMcpClientConnection({
  url: "https://mcp.attio.com/mcp",
  description:
    "Attio CRM: search and update people, companies, deals, lists, notes, tasks, meetings, and call recordings.",
  auth: connect("attio"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

Searches, reads, reports, and read-only SQL run without an approval prompt. Creating, updating, upserting, merging, or deleting records, list entries, views, comments, notes, and tasks requires user approval, and so does any tool Attio adds later.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create attio --name attio --connection-method mcp
vercel env pull
\`\`\`

Each user signs in with their own Attio account, and every call runs with that user's workspace permissions. Users can revoke access from their Attio account settings. \`query-particle-sql\` is not available on every Attio plan. See the [Attio MCP docs](https://docs.attio.com/mcp/overview) for tool details and rate limits, and the [Connections docs](/docs/connections).`,
  },
  bitly: {
    logo: "bitly",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "links", "qr codes", "analytics", "oauth", "connect"],
    authModes: ["user"],
  },
  brex: {
    logo: "brex",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "finance", "expenses", "cards", "spend", "oauth", "connect"],
    authModes: ["user"],
  },
  brightdata: {
    logo: "brightdata",
    docsHref: "https://docs.brightdata.com/products/mcp-server/overview",
    keywords: ["mcp", "web search", "serp", "web scraping", "fetch", "crawl", "oauth", "connect"],
    authModes: ["user"],
    connectors: {
      user: { uid: "brightdata/brightdata", service: "brightdata", name: "brightdata" },
    },
    quickStart: `Create \`agent/connections/brightdata.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/brightdata.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://mcp.brightdata.com/mcp?tools=search_engine,web_fetch",
  description:
    "Bright Data: search Google and Bing and fetch any public web page as Markdown, text, or HTML.",
  auth: connect("brightdata"),
  tools: { allow: ["search_engine", "web_fetch"] },
});
\`\`\`

The URL query and tool allowlist pin the connection to Bright Data's search and page fetch tools (\`search_engine\` and \`web_fetch\`). Pre-built scrapers, dataset queries, and browser automation stay out of the default surface.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create brightdata --name brightdata --connection-method mcp
vercel env pull
\`\`\`

The MCP method signs each user in to their own Bright Data account with OAuth. Each search or fetch costs one credit from the account's monthly free tier, and later requests bill at pay-as-you-go rates. Add \`approval: always()\` from \`eve/tools/approval\` if you want user confirmation before each billed request. To expose scrapers or browser automation, add their tool names to both the \`tools\` query and \`tools.allow\`, and gate them with an approval policy. See the [Bright Data MCP docs](https://docs.brightdata.com/products/mcp-server/overview) and [Connections docs](/docs/connections).`,
  },
  candid: {
    logo: "candid",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "nonprofits", "funders", "grants", "research", "oauth", "connect"],
    authModes: ["user"],
  },
  clickhouse: {
    logo: "clickhouse",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "sql", "analytics", "warehouse", "queries", "oauth", "connect"],
    authModes: ["user"],
  },
  cloudflare: {
    logo: "cloudflare",
    docsHref:
      "https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/",
    keywords: [
      "mcp",
      "dns",
      "workers",
      "r2",
      "zero trust",
      "cdn",
      "infrastructure",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { service: "mcp.cloudflare.com/mcp", name: "cloudflare" } },
    quickStart: `Create \`agent/connections/cloudflare.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/cloudflare.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set(["docs", "search", "whoami"]);

export default defineMcpClientConnection({
  url: "https://mcp.cloudflare.com/mcp",
  description:
    "Cloudflare: search and call the full Cloudflare API (DNS, Workers, R2, Zero Trust, and more) and search Cloudflare developer docs.",
  auth: connect("cloudflare"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

Cloudflare's server uses Code Mode: \`search\` looks up endpoints in the API spec without calling the API, \`execute\` runs generated JavaScript that calls the Cloudflare API, \`docs\` searches developer documentation, and \`whoami\` identifies the connected account. \`search\`, \`docs\`, and \`whoami\` run without an approval prompt. Every \`execute\` call, which can read or change any resource the grant allows, requires user approval, and so does any tool Cloudflare adds later.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create mcp.cloudflare.com/mcp --name cloudflare
vercel env pull
\`\`\`

Each user signs in to Cloudflare and selects the permissions to grant on the consent screen. OAuth grants start with \`user:read\` and \`account:read\`, so choose a broader access preset if the agent needs to change resources. For a single-account setup without Vercel Connect, replace \`auth: connect("cloudflare")\` with \`headers\` that send \`Authorization: Bearer <token>\` from a \`CLOUDFLARE_API_TOKEN\` environment variable, using a scoped [Cloudflare API token](https://dash.cloudflare.com/profile/api-tokens).

Keep the approval gate on \`execute\` unless you have scoped the grant to read-only permissions. See the [Cloudflare API MCP server docs](https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/) and [Connections docs](/docs/connections).`,
  },
  cloudinary: {
    logo: "cloudinary",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "images", "videos", "assets", "media", "oauth", "connect"],
    authModes: ["user"],
  },
  flora: {
    logo: "flora",
    docsHref: "https://flora.ai/mcp",
    keywords: ["mcp", "image", "video", "audio", "3d", "creative", "generation"],
    authModes: ["user"],
    connectors: {
      user: {
        uid: "agents.flora.ai/flora",
        service: "agents.flora.ai/mcp",
        name: "flora",
      },
    },
    quickStart: `Create \`agent/connections/flora.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/flora.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";
import { always } from "eve/tools/approval";

export default defineMcpClientConnection({
  url: "https://agents.flora.ai/mcp",
  description: "FLORA: generate image, video, audio, text, and 3D assets on a canvas.",
  auth: connect("agents.flora.ai/flora"),
  approval: always(),
});
\`\`\`

Connect owns the OAuth flow, and each end-user authorizes in their own browser before their first tool call.`,
    configureNote:
      "Each user signs in to their own FLORA account when they first use a tool. Every FLORA MCP call requires approval, so confirm the quoted cost before approving a generation or technique.",
  },
  coda: {
    logo: "coda",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "docs", "tables", "pages", "oauth", "connect"],
    authModes: ["user"],
  },
  context7: {
    logo: "context7",
    docsHref: "https://context7.com/docs/integrations/eve",
    keywords: [
      "mcp",
      "documentation",
      "library docs",
      "code examples",
      "api reference",
      "coding agent",
      "Upstash",
      "api key",
    ],
    authModes: ["apiKey"],
    apiKey: {
      env: "CONTEXT7_API_KEY",
      header: "authorization",
    },
    quickStart: `Create \`agent/connections/context7.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/context7.ts
import { defineMcpClientConnection } from "eve/connections";

const apiKey = process.env.CONTEXT7_API_KEY;

export default defineMcpClientConnection({
  url: "https://mcp.context7.com/mcp",
  description: "Context7: up-to-date, version-specific library documentation and code examples.",
  auth: apiKey ? { getToken: async () => ({ token: apiKey }) } : undefined,
  tools: { allow: ["resolve-library-id", "query-docs"] },
});
\`\`\`

The allowlist limits the connection to Context7's two read-only documentation tools, \`context7__resolve-library-id\` and \`context7__query-docs\`, even if the server adds more tools later. For a named library, the agent resolves its Context7 library ID first, then queries the docs with that ID. A prompt that already includes an ID such as \`/vercel/next.js\` can skip straight to \`query-docs\`.`,
    configureNote:
      "Create a free API key in the [Context7 dashboard](https://context7.com/dashboard?tab=settings). eve sends it as an Authorization Bearer token, and Context7 uses it to apply your plan's limits. The connection still works without a key, at Context7's anonymous limits. Vercel Connect is not required.",
  },
  context: {
    logo: "context",
    docsHref: "https://docs.context.dev/install-mcp",
    connectors: { user: { service: "mcp.context.dev", name: "context" } },
    keywords: [
      "mcp",
      "web search",
      "web scraping",
      "crawl",
      "extract",
      "parse",
      "brand intelligence",
      "monitoring",
      "batches",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
  },
  egnyte: {
    logo: "egnyte",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "files", "content", "governance", "oauth", "connect"],
    authModes: ["user"],
  },
  embat: {
    logo: "embat",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "treasury", "cash", "payments", "accounting", "oauth", "connect"],
    authModes: ["user"],
  },
  exa: {
    logo: "exa",
    docsHref: "https://docs.exa.ai/reference/exa-mcp",
    keywords: ["mcp", "web search", "search", "web fetch", "crawl", "research", "oauth", "connect"],
    authModes: ["user"],
    connectors: { user: { uid: "exa/exa", service: "exa", name: "exa" } },
    quickStart: `Create \`agent/connections/exa.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/exa.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa",
  description: "Exa: search the web and fetch page content through Exa's hosted MCP server.",
  auth: connect("exa"),

  // For a single-account Exa API key, replace the auth line above with:
  // headers: () => ({ "x-api-key": process.env.EXA_API_KEY! }),

  tools: { allow: ["web_search_exa", "web_fetch_exa"] },
});
\`\`\`

The URL query and tool allowlist pin the connection to Exa's two read-only search and fetch tools (\`web_search_exa\` and \`web_fetch_exa\`), keeping usage-based tools such as \`agent_run\` out of the default surface.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create exa --name exa --connection-method mcp
vercel env pull
\`\`\`

The MCP method signs each user in to their own Exa account. For a single-account setup without Vercel Connect, replace \`auth: connect("exa")\` with \`headers: () => ({ "x-api-key": process.env.EXA_API_KEY! })\` using an API key from the [Exa dashboard](https://dashboard.exa.ai/api-keys).

**Overlap with \`web_search\`:** Models running through Vercel AI Gateway already have built-in Exa-backed web search via \`tool/web_search\`. This connection is mainly useful for direct-provider agents; on a Gateway agent, adding both exposes two search tools. Add \`approval: always()\` if you want user confirmation before billed Exa queries. See the [Exa MCP docs](https://docs.exa.ai/reference/exa-mcp) and [Connections docs](/docs/connections).`,
  },
  firecrawl: {
    logo: "firecrawl",
    docsHref: "https://docs.firecrawl.dev/mcp-server",
    keywords: ["mcp", "web search", "web scraping", "crawl", "parse", "monitoring"],
    authModes: ["apiKey"],
    apiKey: {
      env: "FIRECRAWL_API_KEY",
      header: "Authorization",
    },
    quickStart: `Create \`agent/connections/firecrawl.ts\`. The filename creates the \`firecrawl\` connection. Firecrawl calls can consume usage or create persistent work, so this connection requires approval for every call:

\`\`\`ts
import { always } from "eve/tools/approval";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://mcp.firecrawl.dev/v2/mcp",
  description: "Firecrawl: search, scrape, map, crawl, parse, and monitor web content.",
  headers: () => ({
    Authorization: \`Bearer \${process.env.FIRECRAWL_API_KEY!}\`,
  }),
  approval: always(),
});
\`\`\`

Keep the API key in a server-side environment variable. eve sends it directly to Firecrawl and does not expose it to the model.`,
    configureNote:
      "An API key enables Firecrawl's full tool surface, subject to the plan and team policy. Keep approval enabled, or use tool filters and approval rules that prevent unattended cost-sensitive or persistent actions.",
  },
  fireflies: {
    logo: "fireflies",
    docsHref: "https://docs.fireflies.ai/mcp-tools/overview",
    keywords: [
      "mcp",
      "meetings",
      "transcripts",
      "notes",
      "action items",
      "calls",
      "recordings",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { uid: "fireflies/fireflies", service: "fireflies", name: "fireflies" } },
    quickStart: `Create \`agent/connections/fireflies.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/fireflies.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "fireflies_fetch",
  "fireflies_get_active_meetings",
  "fireflies_get_analytics",
  "fireflies_get_channel",
  "fireflies_get_rule_executions",
  "fireflies_get_soundbites",
  "fireflies_get_summary",
  "fireflies_get_transcript",
  "fireflies_get_transcript_parts",
  "fireflies_get_transcripts",
  "fireflies_get_user",
  "fireflies_get_user_contacts",
  "fireflies_get_usergroups",
  "fireflies_list_channels",
  "fireflies_open_app",
  "fireflies_search",
  "fireflies_show_meeting",
  "fred_session_attachments",
  "fred_session_events",
  "fred_session_gather",
  "fred_session_search",
]);

export default defineMcpClientConnection({
  url: "https://api.fireflies.ai/mcp",
  description:
    "Fireflies: search meetings and read transcripts, summaries, action items, soundbites, and meeting analytics.",
  auth: connect("fireflies"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

Meeting searches, transcripts, summaries, analytics, and Fred session reads run without an approval prompt. Sharing meetings, changing titles, privacy, or channels, creating soundbites, uploading or importing recordings, starting or messaging Fred sessions, and any tool Fireflies adds later require user approval.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create fireflies --name fireflies --connection-method mcp
vercel env pull
\`\`\`

Each user signs in to their own Fireflies account, and write tools act as that user. The Fred session tools appear only when the user keeps the Fred permissions on the Fireflies consent screen, and Fred calls count against Fred usage limits. Available tools vary by Fireflies plan and feature rollout. See the [Fireflies MCP tools reference](https://docs.fireflies.ai/mcp-tools/overview) and [Connections docs](/docs/connections).`,
  },
  fly: {
    logo: "fly",
    docsHref: "https://mcp.fly.io",
    keywords: [
      "mcp",
      "fly",
      "fly.io",
      "sprites",
      "machines",
      "volumes",
      "postgres",
      "infrastructure",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { service: "mcp.fly.io", name: "fly" } },
    quickStart: `Create \`agent/connections/fly.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/fly.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const NO_APPROVAL_TOOLS = new Set([
  // Account and context reads
  "get_fly_context",
  "list_organizations",
  "get_organization",
  "get_launch_requirements",
  // App, Machine, volume, secret metadata, network, and Postgres reads
  "list_apps",
  "get_app",
  "list_machines",
  "get_machine",
  "get_machine_configuration",
  "list_machine_events",
  "list_machine_versions",
  "list_machine_processes",
  "wait_for_machine_state",
  "get_machine_lease",
  "get_machine_metadata",
  "get_machine_metadata_key",
  "get_machine_memory",
  "list_volumes",
  "get_volume",
  "list_volume_snapshots",
  "list_app_secrets",
  "get_app_secret",
  "list_app_ips",
  "list_app_certificates",
  "get_app_certificate",
  "list_postgres_clusters",
  "get_postgres_plans",
  "get_postgres_cluster",
  "list_postgres_backups",
  "list_postgres_databases",
  "list_postgres_extensions",
  "list_postgres_users",
  "list_postgres_active_queries",
  "list_postgres_slow_queries",
  // Sprite reads
  "list_sprites",
  "search_sprite_mentions",
  "open_sprite_inspector",
  "get_sprite_info",
  "exec_list",
  "file_read",
  "file_list",
  "service_list",
  "service_get",
  "service_logs",
  "checkpoint_list",
  "checkpoint_get",
  "policy_network_get",
]);

export default defineMcpClientConnection({
  url: "https://mcp.fly.io",
  description:
    "Fly.io: manage Sprites, apps, Machines, volumes, app secrets, and Managed Postgres.",
  auth: connect("fly"),
  approval: ({ toolName }) =>
    NO_APPROVAL_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

Only the read-only tools listed above run without an approval prompt. Sprites are persistent environments, so running or stopping commands, changing files or services, and creating or restoring checkpoints require user approval. All other tools not listed above, including tools Fly.io adds later, also require approval.`,
    configureNote:
      'Authorization requires an authenticated eve user; during OAuth consent the user chooses organizations, apps, and Sprite scopes on one screen. Start with a read-only prompt such as `"List the Sprites I can access and show the organization name."` Secret tools return metadata only (never secret values).',
  },
  gitlab: {
    logo: "gitlab",
    docsHref: "https://docs.gitlab.com/user/gitlab_duo/model_context_protocol/mcp_server/",
    keywords: [
      "mcp",
      "git",
      "merge requests",
      "issues",
      "ci/cd",
      "pipelines",
      "devops",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { service: "gitlab.com/api/v4/mcp", name: "gitlab" } },
    quickStart: `Create \`agent/connections/gitlab.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/gitlab.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://gitlab.com/api/v4/mcp",
  description:
    "GitLab: search and manage projects, work items, merge requests, repositories, and CI/CD pipelines.",
  auth: connect("gitlab"),
  approval: ({ toolAnnotations }) =>
    toolAnnotations?.readOnlyHint === true && toolAnnotations.destructiveHint !== true
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

The approval policy uses the \`readOnlyHint\` and \`destructiveHint\` annotations that GitLab declares on each tool, the same annotations GitLab's own read-only mode uses. Read-only tools run without an approval prompt. Every tool that creates, updates, or deletes GitLab data requires user approval, and so does any tool without annotations.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create gitlab.com/api/v4/mcp --name gitlab
vercel env pull
\`\`\`

Connect registers itself through GitLab's OAuth dynamic client registration, and each user signs in with their own GitLab account. Tokens carry the \`mcp\` scope, and every tool call runs with that user's project and group permissions. On GitLab.com, a top-level group Owner must allow MCP client access for the group. For GitLab Self-Managed or GitLab Dedicated, replace \`gitlab.com\` in the URL and the Connect service with your instance host.

To limit the toolsets the server returns, add an \`X-Gitlab-Enabled-Mcp-Server-Toolsets\` header such as \`core,work_items\` with \`headers\`. See the [GitLab MCP server docs](https://docs.gitlab.com/user/gitlab_duo/model_context_protocol/mcp_server/) and [Connections docs](/docs/connections).`,
  },
  "hugging-face": {
    logo: "hugging-face",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "models", "datasets", "spaces", "gradio", "ai", "oauth", "connect"],
    authModes: ["user"],
  },
  "incident-io": {
    logo: "incident-io",
    docsHref: "https://docs.incident.io/ai/remote-mcp",
    keywords: [
      "mcp",
      "incidents",
      "on-call",
      "alerts",
      "escalations",
      "status pages",
      "sre",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { service: "mcp.incident.io/mcp", name: "incident-io" } },
    quickStart: `Create \`agent/connections/incident-io.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/incident-io.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "action_list",
  "alert_list",
  "alert_note_list",
  "alert_show",
  "alert_source_list",
  "alert_stats",
  "alert_tag_list",
  "api_operation_list",
  "api_operation_read",
  "api_operation_show",
  "catalog_entry_list",
  "catalog_entry_show",
  "catalog_type_list",
  "change_event_list",
  "change_event_show",
  "chat_thread_list",
  "chat_thread_show",
  "cover_request_list",
  "custom_field_values",
  "dashboard_describe",
  "dashboard_query",
  "dashboard_search",
  "dependent_resource_list",
  "document_search",
  "document_show",
  "duration_metrics_stats",
  "escalation_list",
  "escalation_path_list",
  "escalation_path_show",
  "escalation_show",
  "escalation_stats",
  "external_service_list",
  "external_service_status",
  "follow_up_list",
  "follow_up_stats",
  "glossary_list",
  "help_query",
  "identity_show",
  "incident_list",
  "incident_show",
  "incident_stats",
  "incident_update_list",
  "insights_chart_data_show",
  "insights_chart_explore_url",
  "insights_chart_options",
  "insights_dashboard_list",
  "insights_dashboard_show",
  "investigation_sync",
  "log_filter",
  "log_query",
  "maintenance_window_alerts",
  "maintenance_window_list",
  "memory_recall",
  "metric_query",
  "nexus_health_show",
  "notification_pause_list",
  "notification_rule_list",
  "post_incident_task_list",
  "postmortem_destination_list",
  "postmortem_list",
  "postmortem_show",
  "postmortem_template_list",
  "read_images",
  "resource_list",
  "resource_show",
  "schedule_list",
  "schedule_show",
  "skill_list",
  "skill_show",
  "span_query",
  "span_view",
  "status_page_draft_show",
  "suggestion_list",
  "team_list",
  "team_show",
  "telemetry_guidance_show",
  "telemetry_inspect",
  "time_spent_stats",
  "trace_get",
  "user_list",
  "workflow_list",
  "workflow_run_list",
  "workflow_show",
  "workflow_step_list",
  "workflow_step_show",
  "workflow_trigger_list",
  "workflow_trigger_show",
]);

export default defineMcpClientConnection({
  url: "https://mcp.incident.io/mcp",
  description:
    "incident.io: query incidents, alerts, on-call schedules, escalations, and investigations, and manage incident response.",
  auth: connect("incident-io"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

Reads, searches, stats, telemetry queries, and read-only public API calls run without an approval prompt. Creating or updating incidents, actions, and follow-ups, paging or acknowledging escalations, changing schedules and maintenance windows, drafting or publishing status page updates, running workflows, starting or steering investigations, \`api_operation_write\`, and any tool incident.io adds later require user approval.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create mcp.incident.io/mcp --name incident-io
vercel env pull
\`\`\`

An incident.io admin must turn on the remote MCP server under **Settings → MCP**, and allow the Vercel Connect redirect domain under **Settings → MCP server → Allowed redirect domains**. The remote MCP server is available on Team, Pro, and Enterprise plans. Each user signs in with their own incident.io account and chooses read-only or read-and-write access on the consent screen. Connections last 28 days before the user must approve them again.

For an automated agent without Vercel Connect, replace \`auth: connect("incident-io")\` with \`headers\` that send \`Authorization: Bearer <key>\` from an \`INCIDENT_IO_API_KEY\` environment variable, using a scoped incident.io API key. See the [incident.io remote MCP docs](https://docs.incident.io/ai/remote-mcp) and [Connections docs](/docs/connections).`,
  },
  inkbox: {
    logo: "inkbox",
    docsHref: "https://inkbox.ai/docs/integrations/vercel-eve",
    keywords: [
      "mcp",
      "email",
      "phone",
      "sms",
      "imessage",
      "whatsapp",
      "slack",
      "voice",
      "calls",
      "contacts",
      "notes",
      "a2a",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { uid: "inkbox/inkbox", service: "inkbox", name: "inkbox" } },
    quickStart: `Create \`agent/connections/inkbox.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/inkbox.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const NO_APPROVAL_TOOLS = new Set([
  // Read-only
  "inkbox_identity_get",
  "inkbox_channel_status_get",
  "inkbox_hosted_agent_config_get",
  "inkbox_emails_list",
  "inkbox_email_get",
  "inkbox_email_attachment_get",
  "inkbox_conversations_list",
  "inkbox_conversation_get",
  "inkbox_calls_list",
  "inkbox_call_get",
  "inkbox_call_settings_get",
  "inkbox_contacts_list",
  "inkbox_contact_get",
  "inkbox_contact_memories_list",
  "inkbox_contact_correspondence_list",
  "inkbox_contact_rules_list",
  "inkbox_phone_contact_rule_preflight",
  "inkbox_notes_list",
  "inkbox_note_get",
  "inkbox_sms_onboarding_get",
  "inkbox_sms_consent_get",
  "inkbox_imessage_onboarding_get",
  "inkbox_whatsapp_onboarding_get",
  "inkbox_slack_connections_list",
  "inkbox_slack_channels_list",
  "inkbox_slack_conversation_members_list",
  "inkbox_slack_messages_search",
  "inkbox_slack_message_get",
  "inkbox_slack_users_list",
  "inkbox_slack_user_get",
  "inkbox_slack_file_get",
  "inkbox_a2a_agents_list",
  "inkbox_a2a_tasks_list",
  "inkbox_a2a_task_get",
  // The agent's own bookkeeping
  "inkbox_conversation_mark_read",
  "inkbox_email_flags_update",
  "inkbox_thread_folder_update",
  "inkbox_media_stage",
  "inkbox_email_attachment_upload",
  "inkbox_note_create",
]);

export default defineMcpClientConnection({
  url: "https://inkbox.ai/mcp/vercel",
  description:
    "Inkbox: the agent's own email inbox, phone number, SMS, iMessage, WhatsApp, calls, contacts, and notes.",
  auth: connect("inkbox"),

  // For a single identity with an Inkbox API key, replace the auth line above with:
  // headers: () => ({ "X-API-Key": process.env.INKBOX_API_KEY! }),

  approval: ({ toolName }) =>
    NO_APPROVAL_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

Read-only tools and internal bookkeeping run without an approval prompt. Outbound sends, calls, reactions, deletes, identity or contact changes, and any tool added to the server later require user approval by default.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create inkbox --name inkbox --connection-method mcp
vercel env pull
\`\`\`

Each user authorizes an Inkbox organization and identity in their browser with scope \`inkbox.full_service\`. Each authorization is an independent connection, so connecting a second identity does not disconnect the first, and revoking one connection's refresh token leaves sibling connections intact. Revoking account or organization access affects all connections.

For a single-identity agent without Vercel Connect, replace \`auth: connect("inkbox")\` with \`headers: () => ({ "X-API-Key": process.env.INKBOX_API_KEY! })\` using an identity-scoped Inkbox API key.

**Security and limits:** Inbound email, SMS, iMessage, WhatsApp, and Slack content comes from third parties and should be treated as untrusted. Outbound sends and calls use real addresses and phone numbers under the identity's contact rules, filters, and rate limits, and messaging and calls are metered on your Inkbox plan (US SMS follows 10DLC rules). Connecting does not create schedules or event subscriptions. See the [Inkbox MCP reference](https://inkbox.ai/docs/mcp-server) and [Connections docs](/docs/connections).`,
  },
  jira: {
    logo: "jira",
    docsHref:
      "https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/",
    keywords: [
      "mcp",
      "atlassian",
      "jira",
      "confluence",
      "issues",
      "work items",
      "project management",
      "wiki",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { service: "mcp.atlassian.com/v2/mcp", name: "jira" } },
    quickStart: `Create \`agent/connections/jira.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/jira.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "atlassianUserInfo",
  "discover",
  "executeRead",
  "getAccessibleAtlassianResources",
  "getConfluenceContent",
  "getJiraIssue",
  "getLoomObjectsContent",
  "getTeamworkGraphObject",
  "searchConfluence",
  "searchJiraIssuesUsingJql",
]);

export default defineMcpClientConnection({
  url: "https://mcp.atlassian.com/v2/mcp",
  description:
    "Jira and Confluence: search, read, create, and update work items and pages through Atlassian's remote MCP server.",
  auth: connect("jira"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

Atlassian's server exposes its most-used tools directly and reaches the rest through \`discover\` plus \`executeRead\`, \`executeWrite\`, or \`executeDestructive\`. Reads run without an approval prompt. Creating, editing, transitioning, or commenting on work items, writing Confluence pages, every \`executeWrite\` and \`executeDestructive\` call, Rovo-credit tools such as \`search\` and \`getTeamworkGraphContext\`, and any tool added later require user approval.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create mcp.atlassian.com/v2/mcp --name jira
vercel env pull
\`\`\`

Each user signs in with their Atlassian account and picks the sites they want the agent to use. Every call runs with that user's existing Jira and Confluence permissions. If your organization restricts which domains can connect to the Atlassian MCP server, an admin must allow the Vercel Connect domain under **Atlassian Administration → Rovo → Rovo MCP server**.

Keep the fail-closed approval policy unless you have reviewed a tool's effects. Some reads reached through \`executeRead\` are enriched Teamwork Graph tools that consume Rovo credits. See the [supported tools list](https://support.atlassian.com/atlassian-ai-gateway/docs/supported-tools/) and [Connections docs](/docs/connections).`,
  },
  keenable: {
    logo: "keenable",
    docsHref: "https://docs.keenable.ai/mcp-server",
    keywords: ["mcp", "web search", "search", "fetch", "markdown", "research", "oauth", "connect"],
    authModes: ["user"],
    connectors: { user: { uid: "keenable/keenable", service: "keenable", name: "keenable" } },
    quickStart: `Create \`agent/connections/keenable.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/keenable.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://api.keenable.ai/mcp",
  description: "Keenable: search the web and fetch pages as clean markdown.",
  auth: connect("keenable"),

  // For a single-key setup without Vercel Connect, switch the URL to
  // "https://api.keenable.ai/mcp-public" and replace auth above with:
  // headers: () => ({ "X-Keenable-Title": "eve", "X-API-Key": process.env.KEENABLE_API_KEY! }),

  tools: { allow: ["search_web_pages", "fetch_page_content"] },
});
\`\`\`

The allowlist pins the connection to Keenable's two read-only web search and page fetch tools (\`search_web_pages\` and \`fetch_page_content\`).`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create keenable --name keenable --connection-method mcp
vercel env pull
\`\`\`

The MCP method signs each user in to their own Keenable account. For local development or single-key deployments without Vercel Connect, switch the URL to \`https://api.keenable.ai/mcp-public\` (keyless up to Keenable's per-IP rate limit, or pass \`KEENABLE_API_KEY\` in \`X-API-Key\` from the [Keenable console](https://app.keenable.ai/console) to raise the limit).

See the [Keenable MCP docs](https://docs.keenable.ai/mcp-server) and [Connections docs](/docs/connections).`,
  },
  klaviyo: {
    logo: "klaviyo",
    docsHref: "https://developers.klaviyo.com/en/docs/klaviyo_mcp_server",
    connectors: { user: { service: "mcp.klaviyo.com", name: "klaviyo" } },
    keywords: [
      "mcp",
      "email marketing",
      "sms",
      "campaigns",
      "flows",
      "segments",
      "profiles",
      "ecommerce",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    configureNote:
      "Each user signs in to their own Klaviyo account and needs the Owner, Admin, or Manager role. Klaviyo's tools can send campaigns and change customer data, so add an approval gate or append `?read-only=true` to the URL for read-only access. Tools that read profiles, events, and reviews return customer-supplied text; append `&disable-tools-with-user-generated-content=true` to exclude them.",
  },
  "local-falcon": {
    logo: "local-falcon",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "local seo", "rankings", "ai visibility", "oauth", "connect"],
    authModes: ["user"],
  },
  make: {
    logo: "make",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "scenarios", "workflows", "automation", "oauth", "connect"],
    authModes: ["user"],
  },
  manufact: {
    logo: "manufact",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "mcp servers", "deploy", "monitor", "oauth", "connect"],
    authModes: ["user"],
  },
  mem0: {
    logo: "mem0",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "memory", "agents", "retrieval", "ai", "oauth", "connect"],
    authModes: ["user"],
  },
  miro: {
    logo: "miro",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "boards", "whiteboard", "diagrams", "oauth", "connect"],
    authModes: ["user"],
  },
  mixpanel: {
    logo: "mixpanel",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "events", "funnels", "insights", "analytics", "oauth", "connect"],
    authModes: ["user"],
  },
  natural: {
    logo: "natural",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "payments", "wallets", "transfers", "oauth", "connect"],
    authModes: ["user"],
    configureNote:
      "Natural moves real money. Add an approval gate or tool filters before allowing unattended payment actions.",
  },
  neon: {
    logo: "neon",
    docsHref: "https://neon.com/docs/ai/neon-mcp-server",
    keywords: ["mcp", "postgres", "databases", "branches", "sql", "oauth", "connect"],
    authModes: ["app"],
    connectors: { app: { uid: "neon/neon", service: "neon" } },
    configureNote:
      "Neon's MCP server can modify projects and databases. Use a development or test project, review tool calls, and append `?readonly=true` or `?projectId=<project-id>` to scope access.",
  },
  netlify: {
    logo: "netlify",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "deploys", "sites", "hosting", "oauth", "connect"],
    authModes: ["user"],
  },
  oreilly: {
    logo: "oreilly",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "books", "courses", "learning", "oauth", "connect"],
    authModes: ["user"],
  },
  parallel: {
    logo: "parallel",
    docsHref: "https://docs.parallel.ai/integrations/mcp/quickstart",
    keywords: ["mcp", "web search", "fetch", "extract", "research", "api key"],
    authModes: ["apiKey"],
    apiKey: {
      env: "PARALLEL_API_KEY",
      header: "authorization",
    },
    quickStart: `Create \`agent/connections/parallel.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/parallel.ts
import { defineMcpClientConnection } from "eve/connections";

const apiKey = process.env.PARALLEL_API_KEY;

export default defineMcpClientConnection({
  url: "https://mcp.parallel.ai/mcp?tools=web_search,web_fetch",
  description:
    "Parallel: search the web and fetch page content as LLM-ready excerpts or full Markdown.",
  auth: apiKey ? { getToken: async () => ({ token: apiKey }) } : undefined,
  tools: { allow: ["web_search", "web_fetch"] },
});
\`\`\`

The URL query and tool allowlist pin the connection to Parallel's search and page fetch tools, \`parallel__web_search\` and \`parallel__web_fetch\`. Research, decisions, image search, and vertical search stay out of the default surface.

**Overlap with \`web_search\`:** Models running through Vercel AI Gateway already have Parallel-backed web search via \`tool/web_search\`. This connection is mainly useful for direct-provider agents and for page fetch; on a Gateway agent, adding both exposes two search tools.`,
    configureNote:
      "Create an API key on [Parallel Platform](https://platform.parallel.ai), or install the [Parallel integration](https://vercel.com/marketplace/parallel) from the Vercel Marketplace, which adds `PARALLEL_API_KEY` to your project. eve sends the key as an Authorization Bearer token, and calls are billed to your Parallel account at API rates. Without a key, the connection still works on Parallel's free tier at lower rate limits. Add `approval: always()` from `eve/tools/approval` if you want user confirmation before billed calls. Vercel Connect is not required.",
  },
  planetscale: {
    logo: "planetscale",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "postgres", "mysql", "databases", "oauth", "connect"],
    authModes: ["user"],
  },
  posthog: {
    logo: "posthog",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "insights", "events", "feature flags", "analytics", "oauth", "connect"],
    authModes: ["user"],
  },
  postman: {
    logo: "postman",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "apis", "collections", "workspaces", "oauth", "connect"],
    authModes: ["user"],
  },
  razorpay: {
    logo: "razorpay",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "payments", "settlements", "oauth", "connect"],
    authModes: ["user"],
  },
  resend: {
    logo: "resend",
    docsHref: "https://resend.com/docs/mcp-server",
    keywords: [
      "mcp",
      "email",
      "transactional email",
      "broadcasts",
      "contacts",
      "inbox",
      "domains",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: { user: { uid: "resend/resend", service: "resend", name: "resend" } },
    quickStart: `Create \`agent/connections/resend.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/resend.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "get-automation",
  "get-automation-runs",
  "get-broadcast",
  "get-contact",
  "get-contact-import",
  "get-contact-property",
  "get-domain",
  "get-domain-claim",
  "get-email",
  "get-email-metrics",
  "get-inbox",
  "get-inbox-agent",
  "get-inbox-draft",
  "get-inbox-thread",
  "get-inbox-thread-email",
  "get-log",
  "get-received-email",
  "get-received-email-attachment",
  "get-segment",
  "get-sent-email-attachment",
  "get-suppression",
  "get-template",
  "get-tiptap-json-content",
  "get-topic",
  "get-usage",
  "get-webhook",
  "get-webhook-event",
  "list-api-keys",
  "list-broadcast-clicked-links",
  "list-broadcast-recipients",
  "list-broadcasts",
  "list-contact-imports",
  "list-contact-properties",
  "list-contact-segments",
  "list-contact-topics",
  "list-contacts",
  "list-domains",
  "list-emails",
  "list-inbox-drafts",
  "list-inbox-labels",
  "list-inbox-thread-emails",
  "list-inbox-threads",
  "list-inboxes",
  "list-logs",
  "list-oauth-grants",
  "list-received-email-attachments",
  "list-received-emails",
  "list-segments",
  "list-sent-email-attachments",
  "list-suppressions",
  "list-templates",
  "list-topics",
  "list-webhook-event-attempts",
  "list-webhook-events",
  "list-webhooks",
  "search-inbox-threads",
]);

export default defineMcpClientConnection({
  url: "https://mcp.resend.com/mcp",
  description:
    "Resend: send and read email, and manage domains, contacts, broadcasts, templates, inboxes, and webhooks.",
  auth: connect("resend"),

  // For a single-account Resend API key, replace the auth line above with:
  // headers: () => ({ Authorization: \`Bearer \${process.env.RESEND_API_KEY}\` }),

  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

Reads, lists, and inbox thread searches run without an approval prompt. Sending email or broadcasts, replying to or forwarding inbox email, and creating, updating, verifying, or removing domains, contacts, templates, webhooks, and API keys require user approval, and so does any tool Resend adds later.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create resend --name resend --connection-method mcp
vercel env pull
\`\`\`

The MCP method signs each user in to their own Resend account with OAuth. For a single-account setup without Vercel Connect, replace \`auth: connect("resend")\` with the commented \`headers\` line and set \`RESEND_API_KEY\` to a key from [Resend API keys](https://resend.com/api-keys).

Sending requires a verified domain. Keep the fail-closed approval policy unless you have reviewed a tool's effects. To receive email as a channel instead of calling tools, use [\`channel/chat-sdk-resend\`](/integrations/chat-sdk-resend). See the [Resend MCP docs](https://resend.com/docs/mcp-server) and [Connections docs](/docs/connections).`,
  },
  sanity: {
    logo: "sanity",
    docsHref: "https://www.sanity.io/docs/ai/mcp-server",
    keywords: ["mcp", "cms", "content", "groq", "schemas", "releases", "oauth", "connect"],
    authModes: ["user"],
    connectors: { user: { uid: "sanity/sanity", service: "sanity", name: "sanity" } },
    quickStart: `Create \`agent/connections/sanity.ts\`:

\`\`\`ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://mcp.sanity.io",
  protocolVersionDiscovery: false,
  description:
    "Sanity: query content with GROQ, edit documents, inspect schemas, and manage releases.",
  auth: connect("sanity/sanity"),
});
\`\`\`

Sanity requires the \`initialize\` handshake, so keep \`protocolVersionDiscovery: false\`. See [MCP protocol discovery](/docs/connections/mcp#configure-protocol-discovery).

Each authenticated user authorizes their Sanity account in the browser before the first tool call.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create sanity --name sanity --connection-method mcp
vercel env pull
\`\`\`

The MCP method registers the OAuth client automatically. Sign in with a Sanity account that has access to the projects and datasets your agent needs, and copy the returned connector UID into \`connect()\`.

The MCP server can edit and publish content; use [tool filters and approval gates](/docs/connections/mcp#tool-filters) to control these actions.`,
    relatedResources: [
      {
        title: "Sanity Context extension",
        description:
          "Answer from your Sanity Knowledge Bases and datasets through a read-only Sanity Context MCP endpoint.",
        href: "/integrations/sanity-context",
      },
    ],
  },
  search1api: {
    logo: "search1api",
    docsHref: "https://s1.dev/mcp-server",
    keywords: [
      "mcp",
      "web search",
      "news",
      "crawl",
      "sitemap",
      "trending",
      "research",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: {
      user: { uid: "search1api/search1api", service: "search1api", name: "search1api" },
    },
    quickStart: `Create \`agent/connections/search1api.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/search1api.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";
import { always } from "eve/tools/approval";

export default defineMcpClientConnection({
  url: "https://mcp.search1api.com/mcp",
  description:
    "Search1API: search the live web and news, crawl pages, map sites, and track trending topics.",
  auth: connect("search1api"),

  // For a single-account Search1API key, replace the auth line above with:
  // headers: () => ({ Authorization: \`Bearer \${process.env.SEARCH1API_KEY!}\` }),

  approval: always(),
});
\`\`\`

eve requires user approval for every tool call by default because search and crawl calls consume Search1API credits.`,
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create search1api --name search1api --connection-method mcp
vercel env pull
\`\`\`

The MCP method signs each user in to their own Search1API account and charges calls to their credits. For a single-account setup without Vercel Connect, replace \`auth: connect("search1api")\` with the commented \`headers\` function using a \`SEARCH1API_KEY\` bearer token from [app.s1.dev](https://app.s1.dev).

See the [Search1API MCP docs](https://s1.dev/mcp-server) and [Connections docs](/docs/connections).`,
  },
  sentry: {
    logo: "sentry",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "errors", "issues", "observability", "oauth", "connect"],
    authModes: ["user"],
  },
  similarweb: {
    logo: "similarweb",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "traffic", "market data", "competitive intelligence", "oauth", "connect"],
    authModes: ["user"],
  },
  shop: {
    logo: "shop",
    docsHref: "https://shop.dev/docs",
    keywords: ["mcp", "shopping", "checkout", "shop pay", "commerce", "oauth", "connect"],
    authModes: ["user"],
    connectors: { user: { uid: "shop/shop", service: "shop", name: "shop" } },
    quickStart: `Create \`agent/connections/shop.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/shop.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "ask_business",
  "get_account",
  "get_cart",
  "get_checkout",
  "get_order",
  "get_product",
  "lookup_catalog",
  "lookup_locations",
  "search_catalog",
  "search_locations",
  "search_orders",
]);

export default defineMcpClientConnection({
  url: "https://mcp.shop.com",
  description:
    "Shop: find products, manage carts, orders and delegated budgets, and approve purchases with saved cards.",
  auth: connect("shop"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

Read-only catalog, location, account, cart, checkout, and order lookups run without a prompt. Cart mutations, checkouts, spend permissions, spend requests (including \`get_spend_request\`, which can issue card credentials), and any future server tools require user approval by default.`,
    configure: `Link your project, create the Shop MCP connector with your OAuth client ID and secret from [Shopify Partners](https://www.shopify.com/partners), and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create shop --name shop --connection-method mcp
vercel env pull
\`\`\`

Running \`eve add connection/shop\` prompts for your Shopify Partners OAuth client ID and secret directly and pipes them to Vercel Connect without exposing secrets in command arguments. See the [Shop developer docs](https://shop.dev/docs) and [Connections docs](/docs/connections).`,
  },
  shopify: {
    logo: "shopify",
    docsHref: "https://shopify.dev/docs/apps/build/storefront-mcp",
    keywords: ["mcp", "ucp", "commerce", "products", "carts", "checkouts"],
    authModes: [],
    quickStart: `Create \`agent/connections/shopify.ts\`:

\`\`\`ts
import { defineMcpClientConnection } from "eve/connections";

const SHOPIFY_EXAMPLE_PROFILE =
  "https://shopify.dev/ucp/agent-profiles/examples/2026-08-25/valid-with-capabilities.json";

// Shopify cannot reach localhost. Use its public profile, or expose this route with a tool like ngrok.
function agentProfileUrl(): string {
  if (process.env.EVE_DEV === "1") return SHOPIFY_EXAMPLE_PROFILE;

  return \`https://\${process.env.VERCEL_PROJECT_PRODUCTION_URL}/.well-known/ucp\`;
}

export default defineMcpClientConnection({
  url: \`https://\${process.env.SHOPIFY_STORE_DOMAIN!}/api/ucp/mcp\`,
  description: "Search products and build carts and checkouts on a Shopify storefront.",
  toolCall: {
    providedArguments: {
      meta: ({ callId, session, toolName }) => ({
        "ucp-agent": {
          profile: agentProfileUrl(),
        },

        // Include callId so sibling calls are unique while durable replays reuse the same key.
        ...(["cancel_cart", "complete_checkout", "cancel_checkout"].includes(toolName)
          ? {
              "idempotency-key": \`\${session.id}:\${session.turn.id}:\${toolName}:\${callId}\`,
            }
          : {}),
      }),
    },
  },
});
\`\`\``,
    configure: `Set your Shopify storefront domain:

\`\`\`bash
SHOPIFY_STORE_DOMAIN=your-store.myshopify.com
\`\`\`

During local development, the connection uses Shopify's public example because Shopify cannot reach localhost. To test your profile locally, expose \`/.well-known/ucp\` with [ngrok](https://ngrok.com/). In production, the connection uses the anonymous profile at \`/.well-known/ucp\`.

See Shopify's [agent profile documentation](https://shopify.dev/docs/agents/profiles) for profile requirements.`,
  },
  specstream: {
    logo: "specstream",
    docsHref: "https://specstream.ai/docs/mcp",
    keywords: [
      "mcp",
      "web search",
      "search",
      "deep search",
      "read pages",
      "markdown",
      "research",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: {
      user: { uid: "specstream/specstream", service: "specstream", name: "specstream" },
    },
    quickStart: `Create \`agent/connections/specstream.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/specstream.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";
import { always } from "eve/tools/approval";

export default defineMcpClientConnection({
  url: "https://api.specstream.ai/mcp",
  description: "SpecStream: search the live web and read pages as markdown.",
  auth: connect("specstream"),

  // For a single-account SpecStream API key, replace the auth line above with:
  // headers: () => ({ Authorization: \`Bearer \${process.env.SPECSTREAM_API_KEY!}\` }),

  approval: always(),
});
\`\`\`

eve requires user approval for every tool call by default because SpecStream bills per search, page read, and Deep Search run.`,
    configureNote:
      'For a single-account setup without Vercel Connect, replace `auth: connect("specstream")` with the commented `headers` function using a `SPECSTREAM_API_KEY` bearer token from [SpecStream workspace settings](https://specstream.ai/workspace/settings) (keys can carry their own spending limit).',
  },
  stripe: {
    logo: "stripe",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "payments", "billing", "customers", "oauth", "connect"],
    authModes: ["user"],
  },
  supabase: {
    logo: "supabase",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "postgres", "auth", "storage", "oauth", "connect"],
    authModes: ["user"],
  },
  tavily: {
    logo: "tavily",
    docsHref: "https://docs.tavily.com/documentation/mcp",
    keywords: ["mcp", "web search", "extract", "crawl", "map", "research", "oauth", "connect"],
    authModes: ["user"],
    configure: `Link your project, register the MCP connector, and pull OIDC locally:

\`\`\`bash
vercel link
vercel connect create tavily --name tavily --connection-method mcp
vercel env pull
\`\`\`

The MCP method signs each user in to their own Tavily account. Tool calls use that account's API credits.`,
  },
  "ticket-tailor": {
    logo: "ticket-tailor",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "tickets", "orders", "events", "oauth", "connect"],
    authModes: ["user"],
  },
  ticktick: {
    logo: "ticktick",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "tasks", "habits", "todo", "oauth", "connect"],
    authModes: ["user"],
  },
  tinybird: {
    logo: "tinybird",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "sql", "analytics", "pipes", "datasources", "queries", "connect"],
    authModes: ["app"],
  },
  tinyfish: {
    logo: "tinyfish",
    docsHref: "https://docs.tinyfish.ai/mcp-integration",
    keywords: ["mcp", "web search", "content extraction", "browser automation", "oauth", "connect"],
    authModes: ["user"],
    quickStart: `Create \`agent/connections/tinyfish.ts\`. The connection name is derived from the filename:

\`\`\`ts
// agent/connections/tinyfish.ts
import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "batch_status",
  "fetch_content",
  "get_deep_research",
  "get_monitor",
  "get_run",
  "get_search_usage",
  "get_wallet",
  "list_browser_sessions",
  "list_fetch_usage",
  "list_monitors",
  "list_runs",
  "search",
]);

export default defineMcpClientConnection({
  url: "https://agent.tinyfish.ai/mcp",
  description:
    "TinyFish: search the web, fetch page content, and run browser automation and research.",
  auth: connect("tinyfish"),
  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
\`\`\`

The connection does not require approval for documented read-only tools. It requires approval for every other tool, including unknown future tools.`,
    configureNote:
      "The registry connection requires approval for browser automation, deep research, monitors, browser sessions, wallet actions, cancellations, and unrecognized tools. Keep that fail-closed policy unless you have reviewed the tool's effects and TinyFish credit usage.",
  },
  todoist: {
    logo: "todoist",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "tasks", "projects", "todo", "oauth", "connect"],
    authModes: ["user"],
  },
  upstash: {
    logo: "upstash",
    docsHref: "https://upstash.com/docs/agent-resources/mcp",
    keywords: [
      "mcp",
      "redis",
      "qstash",
      "workflow",
      "vector",
      "search",
      "serverless",
      "oauth",
      "connect",
    ],
    authModes: ["user"],
    connectors: {
      user: { uid: "upstash-redis/upstash", service: "upstash-redis", name: "upstash" },
    },
    configureNote:
      "Upstash's MCP server can delete databases and run arbitrary Redis commands. Choose a read-only grant during OAuth consent unless the agent needs write access. To limit which product tools the agent sees, append a feature group such as `?features=redis` to the MCP URL; this does not make the connection read-only.",
  },
  webflow: {
    logo: "webflow",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "cms", "pages", "sites", "oauth", "connect"],
    authModes: ["user"],
  },
  wix: {
    logo: "wix",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "sites", "apps", "cms", "oauth", "connect"],
    authModes: ["user"],
  },
  zapier: {
    logo: "zapier",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "zaps", "workflows", "apps", "automation", "oauth", "connect"],
    authModes: ["user"],
  },
  zomato: {
    logo: "zomato",
    docsHref: "/docs/connections/mcp",
    keywords: ["mcp", "food", "ordering", "delivery", "oauth", "connect"],
    authModes: ["user"],
  },
};

/**
 * Instrumentation overlay: presentation plus hand-authored setup markdown.
 * Instrumentation entries use hand-authored setup files, so they follow the
 * channel shape (markdown) rather than the generated connection shape.
 */
type InstrumentationPresentation = ChannelPresentation;

const instrumentationPresentations: Record<string, InstrumentationPresentation> = {
  braintrust: {
    logo: "braintrust",
    docsHref: "/docs/observability/instrumentation",
    keywords: ["otel", "opentelemetry", "tracing", "observability", "evals", "monitoring"],
    install: `Add the Braintrust integration from eve's registry:

\`\`\`bash
eve add instrumentation/braintrust
\`\`\`

The integration requires \`braintrust\` 3.44.0 or later.`,

    quickStart: `eve installs Braintrust instrumentation:

\`\`\`ts
// agent/instrumentation/braintrust.ts
import { braintrustEveInstrumentation, initLogger } from "braintrust";

export default braintrustEveInstrumentation({
  metadata: {
    app: "my-eve-agent", // Replace with your app name
  },
  setup: ({ agentName }) => {
    initLogger({
      projectName: agentName,
      apiKey: process.env.BRAINTRUST_API_KEY,
    });
  },
});
\`\`\``,
    configure: `Create an API key in the Braintrust dashboard and expose it as \`BRAINTRUST_API_KEY\`. Replace the \`app\` metadata with your app name. Do not wrap the result in \`defineInstrumentation\`, pass \`defineState\`, or add \`braintrustEveHook\`; the instrumentation handles eve lifecycle events directly. See [Instrumentation](/docs/observability/instrumentation) for content policy and event handling.`,
  },
  "posthog-instrumentation": {
    logo: "posthog",
    docsHref: "/docs/observability/otel",
    keywords: ["otel", "opentelemetry", "tracing", "observability", "generations", "analytics"],
    install: `Add PostHog AI Observability from eve's registry:

\`\`\`bash
eve add instrumentation/posthog
\`\`\``,

    quickStart: `eve installs \`agent/instrumentation/posthog.ts\` with PostHog's trace exporter. It also links spans to the user who initiated the session when an authenticated principal is available:

\`\`\`ts
// agent/instrumentation/posthog.ts
import { PostHogTraceExporter } from "@posthog/ai/otel";
import { otelIntegration } from "eve/instrumentation/otel";

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new PostHogTraceExporter({
    projectToken: process.env.POSTHOG_PROJECT_TOKEN!,
    host: process.env.POSTHOG_HOST,
  }),
  runtimeContext(input) {
    const distinctId =
      input.session.auth.initiator?.principalId ??
      input.session.auth.current?.principalId;

    return distinctId ? { posthog_distinct_id: distinctId } : undefined;
  },
});
\`\`\``,
    configure: `Copy your project token and client API host from PostHog's project settings and expose them as \`POSTHOG_PROJECT_TOKEN\` and \`POSTHOG_HOST\`. Remove \`runtimeContext\` to capture generations anonymously. PostHog groups turns using \`eve.session.id\` and preserves eve's trace hierarchy. See [PostHog's eve installation guide](https://posthog.com/docs/ai-observability/installation/eve) for verification steps and the [OpenTelemetry guide](/docs/observability/otel) for content policy.`,
  },
  "sentry-instrumentation": {
    logo: "sentry",
    docsHref: "/docs/observability/otel",
    keywords: ["otel", "opentelemetry", "tracing", "observability", "otlp", "errors"],
    install: `Add Sentry instrumentation from eve's registry. Sentry ingests OTLP directly, so no Sentry SDK is required:

\`\`\`bash
eve add instrumentation/sentry
\`\`\``,

    quickStart: `Create \`agent/instrumentation/sentry.ts\` and point the OTLP exporter at your project's Sentry traces endpoint:

\`\`\`ts
// agent/instrumentation/sentry.ts
import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: process.env.SENTRY_OTLP_TRACES_ENDPOINT!,
    headers: {
      "x-sentry-auth": \`sentry sentry_key=\${process.env.SENTRY_PUBLIC_KEY}\`,
    },
  }),
});
\`\`\``,
    configure: `Copy the OTLP traces endpoint and public key from your Sentry project under **Settings → Client Keys (DSN)** and expose them as environment variables. This integration uses Sentry's OTLP traces endpoint. Span events are dropped during ingestion. See the [OpenTelemetry guide](/docs/observability/otel) for trace topology and content policy.`,
  },
  "datadog-instrumentation": {
    logo: "datadog",
    docsHref: "/docs/observability/otel",
    keywords: ["otel", "opentelemetry", "tracing", "observability", "apm", "otlp"],
    install: `Add Datadog instrumentation from eve's registry:

\`\`\`bash
eve add instrumentation/datadog
\`\`\``,
    quickStart: `Create \`agent/instrumentation/datadog.ts\` and point the OTLP exporter at Datadog's intake for your site, authenticated with your API key:

\`\`\`ts
// agent/instrumentation/datadog.ts
import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: process.env.DATADOG_OTLP_TRACES_ENDPOINT!,
    headers: { "dd-api-key": process.env.DD_API_KEY! },
  }),
});
\`\`\``,
    configure: `Datadog's direct OTLP trace intake is site-specific; use the endpoint for your site in Datadog's OTLP traces intake docs. For production, Datadog recommends routing through an OpenTelemetry Collector with the Datadog exporter instead. See the [OpenTelemetry guide](/docs/observability/otel) for trace topology and content policy.`,
    relatedResources: [incidentResponseGuide],
  },
  "honeycomb-instrumentation": {
    logo: "honeycomb",
    docsHref: "/docs/observability/otel",
    keywords: ["otel", "opentelemetry", "tracing", "observability", "queries", "otlp"],
    install: `Add Honeycomb instrumentation from eve's registry. Honeycomb ingests OTLP directly:

\`\`\`bash
eve add instrumentation/honeycomb
\`\`\``,

    quickStart: `Create \`agent/instrumentation/honeycomb.ts\` and send traces to Honeycomb's OTLP endpoint with your ingest key:

\`\`\`ts
// agent/instrumentation/honeycomb.ts
import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: "https://api.honeycomb.io/v1/traces",
    headers: { "x-honeycomb-team": process.env.HONEYCOMB_API_KEY! },
  }),
});
\`\`\``,
    configure: `Create an ingest key under your Honeycomb environment settings and expose it as \`HONEYCOMB_API_KEY\`. Spans arrive in a dataset named after your agent (the OTel service name). EU teams use \`https://api.eu1.honeycomb.io/v1/traces\`. See the [OpenTelemetry guide](/docs/observability/otel) for trace topology and content policy.`,
  },
  arize: {
    logo: "arize",
    docsHref: "/docs/observability/otel",
    keywords: ["otel", "opentelemetry", "tracing", "llm observability", "evaluation", "otlp"],
    install: `Add Arize instrumentation from eve's registry. Arize AX ingests OTLP directly:

\`\`\`bash
eve add instrumentation/arize
\`\`\``,

    quickStart: `Create \`agent/instrumentation/arize.ts\` and send traces to Arize's OTLP endpoint with your space ID and API key:

\`\`\`ts
// agent/instrumentation/arize.ts
import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: "https://otlp.arize.com/v1/traces",
    headers: {
      space_id: process.env.ARIZE_SPACE_ID!,
      api_key: process.env.ARIZE_API_KEY!,
    },
  }),
});
\`\`\``,
    configure: `Copy the space ID and API key from your Arize AX space settings and expose them as \`ARIZE_SPACE_ID\` and \`ARIZE_API_KEY\`. See the [OpenTelemetry guide](/docs/observability/otel) for trace topology, resource attributes, and content policy.`,
  },
  raindrop: {
    logo: "raindrop",
    docsHref: "https://www.raindrop.ai/docs/integrations/eve",
    keywords: [
      "otel",
      "opentelemetry",
      "tracing",
      "observability",
      "ai issues",
      "events",
      "raindrop",
    ],
    install: `Add Raindrop instrumentation from eve's registry. This installs \`@raindrop-ai/eve\` and writes both the OpenTelemetry destination and the turn lifecycle provider:

\`\`\`bash
eve add instrumentation/raindrop
\`\`\``,

    quickStart: `Create \`agent/instrumentation/raindrop.ts\` for Raindrop's OpenTelemetry exporter and AI SDK telemetry integration:

\`\`\`ts
// agent/instrumentation/raindrop.ts
import { defineRaindropInstrumentation } from "@raindrop-ai/eve";
import { otelIntegration } from "eve/instrumentation/otel";

export default defineRaindropInstrumentation({
  otelIntegration,
  writeKey: process.env.RAINDROP_WRITE_KEY,
});
\`\`\`

Add \`agent/instrumentation/raindrop-lifecycle.ts\` so Raindrop receives eve's turn lifecycle events (\`turn.started\` and \`turn.settled\`):

\`\`\`ts
// agent/instrumentation/raindrop-lifecycle.ts
import { defineRaindropLifecycle } from "@raindrop-ai/eve";
import { defineInstrumentation } from "eve/instrumentation";

export default defineRaindropLifecycle({ defineInstrumentation });
\`\`\``,
    configure: `Create a write key in the Raindrop dashboard and expose it as \`RAINDROP_WRITE_KEY\`. Passing \`otelIntegration\` and \`defineInstrumentation\` explicitly ensures \`eve build\` bundles the integration without runtime \`node_modules\`. Inputs and outputs are redacted by default; set \`recordInputs: true\` or \`recordOutputs: true\` on \`defineRaindropInstrumentation\` only when you want full prompt and response content captured. See the [Raindrop eve integration docs](https://www.raindrop.ai/docs/integrations/eve) and the [OpenTelemetry guide](/docs/observability/otel).`,
  },
  oodle: {
    logo: "oodle",
    docsHref: "https://docs.oodle.ai/integrations/agent-observability/eve",
    keywords: ["otel", "opentelemetry", "tracing", "observability", "agent observability", "otlp"],
    install: `Add Oodle instrumentation from eve's registry. Oodle ingests OTLP directly:

\`\`\`bash
eve add instrumentation/oodle
\`\`\``,

    quickStart: `Create \`agent/instrumentation/oodle.ts\` and send traces to Oodle's OTLP endpoint with your API key and instance ID:

\`\`\`ts
// agent/instrumentation/oodle.ts
import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: \`https://\${process.env.OODLE_OTLP_ENDPOINT}/v1/traces\`,
    headers: {
      "X-API-KEY": process.env.OODLE_API_KEY!,
      "X-OODLE-INSTANCE": process.env.OODLE_INSTANCE!,
    },
  }),
});
\`\`\``,
    configure: `Open Oodle’s eve integration tile to get your OTLP collector domain, API key, and instance ID. Set \`OODLE_OTLP_ENDPOINT\` to the domain only, without a scheme or path; the template adds \`https://\` and \`/v1/traces\`. Set \`OODLE_API_KEY\` and \`OODLE_INSTANCE\` to the supplied values. The registry template redacts inputs and outputs before export. See [Oodle’s eve guide](https://docs.oodle.ai/integrations/agent-observability/eve) for Oodle setup and the [OpenTelemetry guide](/docs/observability/otel) for trace topology and content policy.`,
  },
  langfuse: {
    logo: "langfuse",
    docsHref: "https://langfuse.com/docs/opentelemetry/get-started",
    keywords: [
      "otel",
      "opentelemetry",
      "tracing",
      "observability",
      "evals",
      "llm observability",
      "otlp",
    ],
    install: `Add Langfuse instrumentation from eve's registry. Langfuse ingests OpenTelemetry spans over OTLP:

\`\`\`bash
eve add instrumentation/langfuse
\`\`\``,
    quickStart: `Create \`agent/instrumentation/langfuse.ts\` and send traces to Langfuse's OTLP endpoint:

\`\`\`ts
// agent/instrumentation/langfuse.ts
import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

const baseUrl = (process.env.LANGFUSE_BASE_URL || "https://cloud.langfuse.com").replace(
  /\\/+$/u,
  "",
);

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: \`\${baseUrl}/api/public/otel/v1/traces\`,
    headers: {
      Authorization: \`Bearer \${process.env.LANGFUSE_SECRET_KEY!}\`,
      "langfuse-project-id": process.env.LANGFUSE_PROJECT_ID!,
      "x-langfuse-ingestion-version": "4",
    },
  }),
});
\`\`\``,
    configure: `Create an API key in your Langfuse project settings and set \`LANGFUSE_SECRET_KEY\` and \`LANGFUSE_PROJECT_ID\`. The template targets Langfuse Cloud and self-hosted Langfuse v4 (older v3 deployments use HTTP Basic authentication with public and secret keys). It defaults to the EU Cloud region (\`https://cloud.langfuse.com\`); set \`LANGFUSE_BASE_URL\` to \`https://us.cloud.langfuse.com\` for US Cloud or your self-hosted v4 URL. The \`x-langfuse-ingestion-version: 4\` header enables real-time ingestion on Langfuse v4, and the registry template redacts inputs and outputs before export. See [Langfuse's OpenTelemetry docs](https://langfuse.com/docs/opentelemetry/get-started) and the [OpenTelemetry guide](/docs/observability/otel) for trace topology and content policy.`,
  },
  langsmith: {
    logo: "langsmith",
    docsHref: "https://docs.langchain.com/langsmith/trace-with-opentelemetry",
    keywords: ["otel", "opentelemetry", "tracing", "observability", "evals", "langchain", "otlp"],
    install: `Add LangSmith instrumentation from eve's registry. LangSmith ingests OpenTelemetry spans over OTLP:

\`\`\`bash
eve add instrumentation/langsmith
\`\`\``,
    quickStart: `Create \`agent/instrumentation/langsmith.ts\` and send traces to LangSmith's OTLP endpoint:

\`\`\`ts
// agent/instrumentation/langsmith.ts
import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

const endpoint = (process.env.LANGSMITH_ENDPOINT || "https://api.smith.langchain.com").replace(
  /\\/+$/u,
  "",
);

const headers: Record<string, string> = {
  "x-api-key": process.env.LANGSMITH_API_KEY!,
};
if (process.env.LANGSMITH_PROJECT) {
  headers["Langsmith-Project"] = process.env.LANGSMITH_PROJECT;
}

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: \`\${endpoint}/otel/v1/traces\`,
    headers,
  }),
});
\`\`\``,
    configure: `Set \`LANGSMITH_API_KEY\` from your LangSmith workspace settings and optionally set \`LANGSMITH_PROJECT\` to route traces to a specific project (or replace it with \`Langsmith-Agent-Id\` and \`Langsmith-Agent-Environment\` headers for LangSmith agent addressing). The template defaults to \`https://api.smith.langchain.com\`; set \`LANGSMITH_ENDPOINT\` for EU (\`https://eu.api.smith.langchain.com\`), APAC, AWS US, or BYOC deployments. The registry template redacts inputs and outputs before export. See [LangSmith's OpenTelemetry docs](https://docs.langchain.com/langsmith/trace-with-opentelemetry) and the [OpenTelemetry guide](/docs/observability/otel) for trace topology and content policy.`,
  },
  laminar: {
    logo: "laminar",
    docsHref: "https://docs.lmnr.ai/tracing/otel",
    keywords: ["otel", "opentelemetry", "tracing", "observability", "evals", "lmnr", "otlp"],
    install: `Add Laminar instrumentation from eve's registry. Laminar ingests OpenTelemetry spans directly over OTLP:

\`\`\`bash
eve add instrumentation/laminar
\`\`\``,
    quickStart: `Create \`agent/instrumentation/laminar.ts\` and send traces to Laminar's OTLP endpoint:

\`\`\`ts
// agent/instrumentation/laminar.ts
import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

const baseUrl = (process.env.LMNR_BASE_URL || "https://api.lmnr.ai").replace(/\\/+$/u, "");

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: \`\${baseUrl}/v1/traces\`,
    headers: {
      Authorization: \`Bearer \${process.env.LMNR_PROJECT_API_KEY!}\`,
    },
  }),
});
\`\`\``,
    configure: `Create a project API key in Laminar and set \`LMNR_PROJECT_API_KEY\`. The template defaults to Laminar Cloud (\`https://api.lmnr.ai\`); set \`LMNR_BASE_URL\` if you run a self-hosted Laminar instance. The registry template redacts inputs and outputs before export. See [Laminar's OpenTelemetry docs](https://docs.lmnr.ai/tracing/otel) and the [OpenTelemetry guide](/docs/observability/otel) for trace topology and content policy.`,
  },
  jaeger: {
    logo: "jaeger",
    docsHref: "/docs/observability/otel",
    keywords: ["otel", "opentelemetry", "tracing", "observability", "local", "self-hosted"],
    install: `Add Jaeger instrumentation from eve's registry:

\`\`\`bash
eve add instrumentation/jaeger
\`\`\``,
    quickStart: `Create \`agent/instrumentation/jaeger.ts\` and point the OTLP exporter at your Jaeger collector:

\`\`\`ts
// agent/instrumentation/jaeger.ts
import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: "http://localhost:4318/v1/traces",
  }),
});
\`\`\``,
    configure: `Run Jaeger locally with Docker and open the UI at \`http://localhost:16686\`:

\`\`\`bash
docker run --rm -p 16686:16686 -p 4318:4318 jaegertracing/jaeger:latest
\`\`\`

Point the exporter at your collector's OTLP HTTP endpoint when self-hosting. See the [OpenTelemetry guide](/docs/observability/otel) for trace topology and content policy.`,
  },
};

function buildChannel(entry: IntegrationEntry): Integration {
  const presentation = channelPresentations[entry.slug];
  if (presentation === undefined) {
    throw new Error(
      `Channel "${entry.slug}" is in the catalog gallery but has no docs presentation.`,
    );
  }
  return {
    slug: entry.slug,
    name: entry.name,
    type: "channel",
    tagline: entry.tagline,
    logo: presentation.logo,
    badge: presentation.badge,
    docsHref: presentation.docsHref,
    keywords: presentation.keywords,
    install: presentation.install,
    quickStart: presentation.quickStart,
    configure: presentation.configure,
    relatedResources: presentation.relatedResources,
  };
}

function buildConnection(entry: IntegrationEntry): Integration {
  const presentation = connectionPresentations[entry.slug];
  if (presentation === undefined) {
    throw new Error(
      `Connection "${entry.slug}" is in the catalog gallery but has no docs presentation.`,
    );
  }
  if (entry.connection === undefined) {
    throw new Error(`Catalog connection "${entry.slug}" is missing its connection identity.`);
  }
  const identity: ConnectionIdentity = entry.connection;
  const { logo, docsHref, keywords, quickStart, configure, relatedResources, ...setup } =
    presentation;
  const spec: ConnectionSpec = {
    ...setup,
    description: identity.description,
  };
  if (identity.mcp !== undefined) spec.mcp = identity.mcp;
  if (identity.openapi !== undefined) spec.openapi = identity.openapi;
  return {
    slug: entry.slug,
    name: entry.name,
    type: "connection",
    tagline: entry.tagline,
    protocols: protocolsForIdentity(identity),
    logo,
    docsHref,
    keywords,
    quickStart,
    configure,
    connection: spec,
    relatedResources,
  };
}

function buildExtension(entry: IntegrationEntry): Integration {
  const presentation = extensionPresentations[entry.slug];
  if (presentation === undefined) {
    throw new Error(
      `Extension "${entry.slug}" is in the catalog gallery but has no docs presentation.`,
    );
  }
  return {
    slug: entry.slug,
    name: entry.name,
    type: "extension",
    tagline: entry.tagline,
    logo: presentation.logo,
    docsHref: presentation.docsHref,
    keywords: presentation.keywords,
    install: presentation.install,
    quickStart: presentation.quickStart,
    configure: presentation.configure,
    relatedResources: presentation.relatedResources,
  };
}

function buildMemory(entry: IntegrationEntry): Integration {
  const presentation = memoryPresentations[entry.slug];
  if (presentation === undefined) {
    throw new Error(
      `Memory provider "${entry.slug}" is in the catalog gallery but has no docs presentation.`,
    );
  }
  return {
    slug: entry.slug,
    name: entry.name,
    type: "memory",
    tagline: entry.tagline,
    logo: presentation.logo,
    docsHref: presentation.docsHref,
    keywords: presentation.keywords,
    install: presentation.install,
    quickStart: presentation.quickStart,
    configure: presentation.configure,
    relatedResources: presentation.relatedResources,
  };
}

function buildInstrumentation(entry: IntegrationEntry): Integration {
  const presentation = instrumentationPresentations[entry.slug];
  if (presentation === undefined) {
    throw new Error(
      `Instrumentation entry "${entry.slug}" is in the catalog gallery but has no docs presentation.`,
    );
  }
  return {
    slug: entry.slug,
    name: entry.name,
    type: "instrumentation",
    tagline: entry.tagline,
    logo: presentation.logo,
    docsHref: presentation.docsHref,
    keywords: presentation.keywords,
    install: presentation.install,
    quickStart: presentation.quickStart,
    configure: presentation.configure,
    relatedResources: presentation.relatedResources,
  };
}

const channels: Integration[] = channelEntries()
  .filter((entry) => entry.surfaces.gallery)
  .map(buildChannel)
  .sort(compareForGallery);

const connections: Integration[] = connectionEntries()
  .filter((entry) => entry.surfaces.gallery)
  .map(buildConnection)
  .sort(compareForGallery);

const extensions: Integration[] = extensionEntries()
  .filter((entry) => entry.surfaces.gallery)
  .map(buildExtension)
  .sort(compareForGallery);

const memory: Integration[] = memoryEntries()
  .filter((entry) => entry.surfaces.gallery)
  .map(buildMemory)
  .sort(compareForGallery);

const instrumentation: Integration[] = instrumentationEntries()
  .filter((entry) => entry.surfaces.gallery)
  .map(buildInstrumentation)
  .sort(compareForGallery);

/** Display label for each connection protocol. */
export const protocolLabel: Record<ConnectionProtocol, string> = {
  mcp: "MCP",
  openapi: "OpenAPI",
};

/** Accent badge classes per protocol, readable in light and dark mode. */
export const protocolBadgeClassName: Record<ConnectionProtocol, string> = {
  mcp: "bg-blue-100 text-blue-900",
  openapi: "bg-purple-100 text-purple-900",
};

/** Display label for each auth mode. */
export const authModeLabel: Record<AuthMode, string> = {
  user: "User",
  app: "App",
  jwtBearer: "JWT bearer",
  apiKey: "API key",
};

export const integrations: Integration[] = [
  ...channels,
  ...extensions,
  ...memory,
  ...connections,
  ...instrumentation,
];

export const getIntegration = (slug: string): Integration | undefined =>
  integrations.find((integration) => integration.slug === slug);
