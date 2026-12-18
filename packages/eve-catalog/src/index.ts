export type IntegrationKind = "channel" | "connection" | "extension" | "instrumentation" | "memory";

export type ConnectionProtocol = "mcp" | "openapi";

export interface McpTransport {
  url: string;
  headers?: Record<string, string>;
}

export interface OpenApiTransport {
  spec: string;
  baseUrl: string;
  headers?: Record<string, string>;
}

export interface ConnectionIdentity {
  description: string;
  mcp?: McpTransport;
  openapi?: OpenApiTransport;
}

export interface IntegrationSurfaces {
  scaffoldable: boolean;
  registry: boolean;
  gallery: boolean;
}

export interface IntegrationEntry {
  slug: string;
  name: string;
  kind: IntegrationKind;
  tagline: string;
  surfaces: IntegrationSurfaces;
  connection?: ConnectionIdentity;
  variants?: readonly string[];
}

export function connectionProtocols(connection: ConnectionIdentity): ConnectionProtocol[] {
  return [
    connection.mcp ? ("mcp" as const) : null,
    connection.openapi ? ("openapi" as const) : null,
  ].filter((protocol): protocol is ConnectionProtocol => protocol !== null);
}

export const INTEGRATIONS: readonly IntegrationEntry[] = [
  {
    slug: "eve",
    name: "Web Chat",
    kind: "channel",
    tagline: "Embed a first-party web chat UI backed by your agent.",
    surfaces: { scaffoldable: true, registry: true, gallery: true },
    variants: ["web-tanstack", "web-sign-in-with-vercel"],
  },
  {
    slug: "assistant-ui",
    name: "assistant-ui",
    kind: "channel",
    tagline: "Build a customizable React chat UI backed by your eve agent.",
    surfaces: { scaffoldable: false, registry: false, gallery: true },
  },
  {
    slug: "slack",
    name: "Slack",
    kind: "channel",
    tagline: "Mention your agent in channels and DMs, with Connect-managed auth.",
    surfaces: { scaffoldable: true, registry: true, gallery: true },
  },
  {
    slug: "discord",
    name: "Discord",
    kind: "channel",
    tagline: "Run your agent as a Discord bot across servers and threads.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "teams",
    name: "Microsoft Teams",
    kind: "channel",
    tagline: "Bring your agent into Teams chats and channels.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "telegram",
    name: "Telegram",
    kind: "channel",
    tagline: "Connect your agent to a Telegram bot for 1:1 and group chats.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "twilio",
    name: "Twilio",
    kind: "channel",
    tagline: "Put your agent on a phone number: SMS and speech-transcribed calls.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "recall",
    name: "Recall.ai",
    kind: "channel",
    tagline: "Put your agent in Zoom, Google Meet, and Teams meetings through Recall.ai bots.",
    surfaces: { scaffoldable: false, registry: true, gallery: false },
  },
  {
    slug: "blooio",
    name: "Blooio",
    kind: "channel",
    tagline: "Send and receive iMessage, RCS, and SMS through Blooio.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "github",
    name: "GitHub",
    kind: "channel",
    tagline:
      "Drive your agent from issues, pull requests, and comments, with guided Connect setup.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "linear-agent",
    name: "Linear Agent",
    kind: "channel",
    tagline:
      "Delegate Linear issues and comments through Agent Sessions, with guided Connect setup.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-gchat",
    name: "Google Chat",
    kind: "channel",
    tagline: "Google Chat spaces and DMs via the Chat SDK.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-whatsapp",
    name: "WhatsApp",
    kind: "channel",
    tagline: "Customer messaging through WhatsApp Business Cloud via the Chat SDK.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-x",
    name: "X",
    kind: "channel",
    tagline: "Public mentions and DMs on X via the Chat SDK.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-messenger",
    name: "Messenger",
    kind: "channel",
    tagline: "Facebook Messenger bots with templates, buttons, and reactions via the Chat SDK.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-zernio",
    name: "Zernio",
    kind: "channel",
    tagline: "Reach seven social and messaging platforms through one Zernio integration.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-velt",
    name: "Velt",
    kind: "channel",
    tagline: "Add agents to anchored comments across documents, canvases, PDFs, and video.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-sendblue",
    name: "Sendblue",
    kind: "channel",
    tagline: "Send and receive iMessage, SMS, and RCS through Sendblue.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-novu",
    name: "Novu",
    kind: "channel",
    tagline: "Reach Slack, Teams, WhatsApp, Telegram, and email through Novu.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-liveblocks",
    name: "Liveblocks",
    kind: "channel",
    tagline: "Bring your agent into Liveblocks comment threads, mentions, and reactions.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "linq",
    name: "Linq",
    kind: "channel",
    tagline: "iMessage and SMS conversations through Linq, with guided Connect or portable setup.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-kapso",
    name: "Kapso",
    kind: "channel",
    tagline: "Managed WhatsApp conversations, media, buttons, and history through Kapso.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "photon",
    name: "Photon",
    kind: "channel",
    tagline: "iMessage through Photon, with guided project and phone setup.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-dial",
    name: "Dial",
    kind: "channel",
    tagline: "Give your agent a phone number for SMS, MMS, iMessage, and voice transcripts.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-agentphone",
    name: "AgentPhone",
    kind: "channel",
    tagline: "SMS, MMS, iMessage, and voice conversations through AgentPhone.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-lark",
    name: "Lark / Feishu",
    kind: "channel",
    tagline: "Lark and Feishu chats via the Chat SDK.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-beeper",
    name: "Beeper",
    kind: "channel",
    tagline: "Matrix rooms and bridged messaging networks through Beeper.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-resend",
    name: "Resend",
    kind: "channel",
    tagline: "Send and receive threaded email through Resend via the Chat SDK.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-gmail",
    name: "Gmail",
    kind: "channel",
    tagline: "Turn labelled Gmail threads into agent conversations via the Chat SDK.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "chat-sdk-inkbox",
    name: "Inkbox",
    kind: "channel",
    tagline:
      "Receive and reply to email, SMS/MMS, iMessage, Slack, and post-call follow-ups through Inkbox.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "agent-browser",
    name: "agent-browser",
    kind: "extension",
    tagline: "Add browser automation tools backed by agent-browser to an eve agent.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "agent-desktop",
    name: "agent-desktop",
    kind: "extension",
    tagline:
      "Operate native Linux desktop apps through their accessibility trees in an eve sandbox.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "board",
    name: "Vercel Board",
    kind: "extension",
    tagline: "Let an eve agent watch board channels, reply in threads, and claim tasks.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "code",
    name: "Code",
    kind: "extension",
    tagline: "Add project instructions, coding skills, and sandbox tooling to an eve agent.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "self-improvement",
    name: "Self-Improvement",
    kind: "extension",
    tagline:
      "Review agent outcomes on a schedule and propose tested improvements as GitHub pull requests.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "blitzreels",
    name: "BlitzReels",
    kind: "extension",
    tagline: "Turn long videos into short clips, generate media, repair edits, and export.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "mux-video",
    name: "Mux Video",
    kind: "extension",
    tagline: "Create and inspect video assets, make clips, and run Mux Robots workflows.",
    surfaces: { scaffoldable: false, registry: false, gallery: true },
  },
  {
    slug: "browserbase",
    name: "Browserbase",
    kind: "extension",
    tagline: "Automate and inspect browser pages with Browserbase and Stagehand.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "github-tools",
    name: "GitHub Tools",
    kind: "extension",
    tagline: "Add scoped GitHub tools with Vercel Connect authentication and approval rules.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "jetty",
    name: "Jetty",
    kind: "extension",
    tagline: "Grade agent turns, compare experiments, and store durable evaluation trajectories.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "link",
    name: "Link",
    kind: "extension",
    tagline: "Give your eve agent guarded access to Link wallet and purchase tools.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "nimble",
    name: "Nimble",
    kind: "extension",
    tagline: "Search the web, extract page content, and run multi-source research with Nimble.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "kernel",
    name: "KERNEL",
    kind: "extension",
    tagline:
      "Let your eve agent use the Internet with KERNEL browser infra, o11y, and stealth. Integrated natively with Vercel Connect and AI Gateway.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "sanity-context",
    name: "Sanity Context",
    kind: "extension",
    tagline: "Answer from your Sanity content.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "file",
    name: "File memory",
    kind: "memory",
    tagline:
      "Store durable per-principal memory in a private Vercel Blob store provisioned for the agent.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "supermemory",
    name: "Supermemory",
    kind: "memory",
    tagline:
      "Give your agents long-term memory, user profiles, and SuperRAG across conversations and context.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "upstash-agentkit",
    name: "Upstash AgentKit",
    kind: "memory",
    tagline:
      "Give your agents ranked recall and automatic capture on Upstash Redis, or a Redis backend for file memory.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "arcana",
    name: "Kybernesis Arcana",
    kind: "memory",
    tagline:
      "Give your agents workspace-scoped long-term memory with automatic recall and deliberate storage.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "hindsight",
    name: "Hindsight",
    kind: "memory",
    tagline: "Recall relevant context before every turn and retain each exchange automatically.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "memanto",
    name: "Memanto",
    kind: "memory",
    tagline:
      "Recall relevant long-term context and let agents deliberately save durable user memories.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "memco",
    name: "memco",
    kind: "memory",
    tagline:
      "Give agents shared memory to learn from work and each other, with separate networks for each customer.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "claude-mem",
    name: "claude-mem",
    kind: "memory",
    tagline:
      "Long-term memory on hosted claude-mem that records each turn, with opt-in recall of your Claude Code and Codex work for single-owner agents.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "browser-use",
    name: "Browser Use",
    kind: "connection",
    tagline: "Run managed browser automation tasks through Browser Use's MCP server.",
    surfaces: { scaffoldable: true, registry: true, gallery: true },
    connection: {
      description:
        "Browser Use: run browser automation tasks, inspect sessions, and manage browser profiles.",
      mcp: { url: "https://api.browser-use.com/v3/mcp" },
    },
  },
  {
    slug: "dataforseo",
    name: "DataForSEO",
    kind: "connection",
    tagline: "Run SEO, keyword, and SERP data lookups through DataForSEO's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "DataForSEO: run SEO, keyword, and SERP data lookups through DataForSEO's MCP server.",
      mcp: { url: "https://mcp.dataforseo.com/v3/mcp" },
    },
  },
  {
    slug: "waydock",
    name: "Waydock",
    kind: "connection",
    tagline: "Access mail, calendar, meetings, tasks, and follow-ups through Waydock's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Waydock: access the user's mail, calendar, meetings, tasks, and follow-ups through its MCP server.",
      mcp: { url: "https://mcp.waydock.ai/mcp" },
    },
  },
  {
    slug: "vercel",
    name: "Vercel",
    kind: "connection",
    tagline: "Manage Vercel projects, deployments, and logs through Vercel's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Vercel: manage projects and deployments, inspect logs, and search documentation.",
      mcp: { url: "https://mcp.vercel.com" },
    },
  },
  {
    slug: "linear",
    name: "Linear",
    kind: "connection",
    tagline: "Issues, projects, cycles, and comments via Linear's MCP server.",
    surfaces: { scaffoldable: true, registry: true, gallery: true },
    connection: {
      description: "Linear workspace: issues, projects, cycles, and comments.",
      mcp: { url: "https://mcp.linear.app/mcp" },
    },
  },
  {
    slug: "sent",
    name: "Sent",
    kind: "connection",
    tagline: "Send and track SMS, WhatsApp, and RCS through Sent's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Sent business messaging: send and track SMS, WhatsApp, and RCS; manage contacts and templates; inspect analytics, balance, and account readiness.",
      mcp: { url: "https://mcp.sent.dm/mcp" },
    },
  },
  {
    slug: "notion",
    name: "Notion",
    kind: "connection",
    tagline: "Search and edit Notion pages and databases over MCP or OpenAPI.",
    surfaces: { scaffoldable: true, registry: true, gallery: true },
    connection: {
      description: "Notion workspace: search and edit pages and databases.",
      mcp: { url: "https://mcp.notion.com/mcp" },
      openapi: {
        spec: "https://developers.notion.com/openapi.json",
        baseUrl: "https://api.notion.com",
        headers: { "Notion-Version": "2026-03-11" },
      },
    },
  },
  {
    slug: "datadog",
    name: "Datadog",
    kind: "connection",
    tagline: "Query metrics, monitors, and logs through Datadog's MCP server.",
    surfaces: { scaffoldable: true, registry: true, gallery: true },
    connection: {
      description: "Datadog: query metrics, monitors, logs, and incidents.",
      mcp: { url: "https://mcp.datadoghq.com/v1/mcp" },
    },
  },
  {
    slug: "honeycomb",
    name: "Honeycomb",
    kind: "connection",
    tagline: "Explore traces and run queries through Honeycomb's MCP server.",
    surfaces: { scaffoldable: true, registry: true, gallery: true },
    connection: {
      description: "Honeycomb: explore traces, run queries, and inspect datasets.",
      mcp: { url: "https://mcp.honeycomb.io/mcp" },
    },
  },
  {
    slug: "agentcard",
    name: "Agentcard",
    kind: "connection",
    tagline: "Shop online and issue single-use virtual cards.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Agentcard: the agent's wallet. Shop and check out at real merchants (DoorDash, Good Eggs, flights) with the conversational `buy` tool (thread conversation_id on follow-ups), issue a single-use virtual card to pay at any checkout, let the user add their own card, and manage the cash that funds it: balance, top-ups, transactions, KYC, human support.",
      mcp: { url: "https://mcp.agentcard.sh/mcp" },
    },
  },
  {
    slug: "airtable",
    name: "Airtable",
    kind: "connection",
    tagline: "Bases, tables, and records through Airtable's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Airtable: bases, tables, and records.",
      mcp: { url: "https://mcp.airtable.com/mcp" },
    },
  },
  {
    slug: "attio",
    name: "Attio",
    kind: "connection",
    tagline: "Search and update CRM records, lists, notes, and tasks through Attio's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Attio CRM: search and update people, companies, deals, lists, notes, tasks, meetings, and call recordings.",
      mcp: { url: "https://mcp.attio.com/mcp" },
    },
  },
  {
    slug: "bitly",
    name: "Bitly",
    kind: "connection",
    tagline: "Shorten links, generate QR Codes, and track performance.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Bitly: shorten links, generate QR Codes, and track link performance.",
      mcp: { url: "https://api-ssl.bitly.com/v4/mcp" },
    },
  },
  {
    slug: "brex",
    name: "Brex",
    kind: "connection",
    tagline: "Expenses, cards, and cash through Brex's finance automation.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Brex: expenses, cards, budgets, and cash.",
      mcp: { url: "https://api.brex.com/mcp" },
    },
  },
  {
    slug: "brightdata",
    name: "Bright Data",
    kind: "connection",
    tagline: "Search the web and fetch page content through Bright Data's hosted MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Bright Data: search Google and Bing and fetch any public web page as Markdown, text, or HTML.",
      mcp: { url: "https://mcp.brightdata.com/mcp?tools=search_engine,web_fetch" },
    },
  },
  {
    slug: "candid",
    name: "Candid",
    kind: "connection",
    tagline: "Research nonprofits and funders using Candid's data.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Candid: research nonprofits, funders, and grants.",
      mcp: { url: "https://mcp.candid.org/mcp" },
    },
  },
  {
    slug: "clickhouse",
    name: "ClickHouse",
    kind: "connection",
    tagline: "Query and explore your ClickHouse Cloud data.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "ClickHouse Cloud: query and explore databases and tables.",
      mcp: { url: "https://mcp.clickhouse.cloud/mcp" },
    },
  },
  {
    slug: "cloudflare",
    name: "Cloudflare",
    kind: "connection",
    tagline:
      "Search and call the Cloudflare API and developer docs through Cloudflare's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Cloudflare: search and call the full Cloudflare API (DNS, Workers, R2, Zero Trust, and more) and search Cloudflare developer docs.",
      mcp: { url: "https://mcp.cloudflare.com/mcp" },
    },
  },
  {
    slug: "cloudinary",
    name: "Cloudinary",
    kind: "connection",
    tagline: "Manage, transform, and deliver your images and videos.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Cloudinary: manage, transform, and deliver image and video assets.",
      mcp: { url: "https://asset-management.mcp.cloudinary.com/mcp" },
    },
  },
  {
    slug: "coda",
    name: "Coda",
    kind: "connection",
    tagline: "Create, search, and update docs and tables.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Coda: create, search, and update docs and tables.",
      mcp: { url: "https://coda.io/apis/mcp" },
    },
  },
  {
    slug: "context",
    name: "context.dev",
    kind: "connection",
    tagline: "Search, scrape, extract, and monitor live web data.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "context.dev: search the live web, scrape and crawl sites, extract structured data, parse files, retrieve brand intelligence, monitor changes, and run batch jobs.",
      mcp: { url: "https://mcp.context.dev/mcp" },
    },
  },
  {
    slug: "context7",
    name: "Context7",
    kind: "connection",
    tagline: "Look up up-to-date, version-specific library docs and code examples.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Context7: up-to-date, version-specific library documentation and code examples.",
      mcp: { url: "https://mcp.context7.com/mcp" },
    },
  },
  {
    slug: "flora",
    name: "FLORA",
    kind: "connection",
    tagline: "Generate image, video, audio, text, and 3D assets through FLORA's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "FLORA: generate image, video, audio, text, and 3D assets on a canvas.",
      mcp: { url: "https://agents.flora.ai/mcp" },
    },
  },
  {
    slug: "egnyte",
    name: "Egnyte",
    kind: "connection",
    tagline: "Securely access and analyze Egnyte content.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Egnyte: search, access, and analyze governed content.",
      mcp: { url: "https://mcp-server.egnyte.com/mcp" },
    },
  },
  {
    slug: "embat",
    name: "Embat",
    kind: "connection",
    tagline: "Ask Embat about cash, debt, payments, and accounting.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Embat: cash, debt, payments, and accounting.",
      mcp: { url: "https://tellme.embat.io/mcp" },
    },
  },
  {
    slug: "exa",
    name: "Exa",
    kind: "connection",
    tagline: "Search the web and fetch page content through Exa's hosted MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Exa: search the web and fetch page content through Exa's hosted MCP server.",
      mcp: { url: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa" },
    },
  },
  {
    slug: "firecrawl",
    name: "Firecrawl",
    kind: "connection",
    tagline: "Search, scrape, map, crawl, parse, and monitor web content.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Firecrawl: search, scrape, map, crawl, parse, and monitor web content.",
      mcp: { url: "https://mcp.firecrawl.dev/v2/mcp" },
    },
  },
  {
    slug: "fireflies",
    name: "Fireflies",
    kind: "connection",
    tagline:
      "Search meetings and read transcripts, summaries, and action items through Fireflies' MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Fireflies: search meetings and read transcripts, summaries, action items, soundbites, and meeting analytics.",
      mcp: { url: "https://api.fireflies.ai/mcp" },
    },
  },
  {
    slug: "fly",
    name: "Fly.io",
    kind: "connection",
    tagline: "Manage Sprites, apps, Machines, and Managed Postgres through Fly.io's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Fly.io: manage Sprites, apps, Machines, volumes, app secrets, and Managed Postgres.",
      mcp: { url: "https://mcp.fly.io" },
    },
  },
  {
    slug: "gitlab",
    name: "GitLab",
    kind: "connection",
    tagline:
      "Work with GitLab projects, issues, merge requests, and pipelines through GitLab's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "GitLab: search and manage projects, work items, merge requests, repositories, and CI/CD pipelines.",
      mcp: { url: "https://gitlab.com/api/v4/mcp" },
    },
  },
  {
    slug: "hugging-face",
    name: "Hugging Face",
    kind: "connection",
    tagline: "Access the Hugging Face Hub and thousands of Gradio apps.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Hugging Face: models, datasets, Spaces, and Gradio apps on the Hub.",
      mcp: { url: "https://huggingface.co/mcp?login&gradio=none" },
    },
  },
  {
    slug: "incident-io",
    name: "incident.io",
    kind: "connection",
    tagline:
      "Query incidents, alerts, and on-call, and manage incident response through incident.io's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "incident.io: query incidents, alerts, on-call schedules, escalations, and investigations, and manage incident response.",
      mcp: { url: "https://mcp.incident.io/mcp" },
    },
  },
  {
    slug: "inkbox",
    name: "Inkbox",
    kind: "connection",
    tagline: "Connect an eve agent to Inkbox email, phone, SMS, iMessage, and WhatsApp.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Inkbox: the agent's own email inbox, phone number, SMS, iMessage, WhatsApp, calls, contacts, and notes.",
      mcp: { url: "https://inkbox.ai/mcp/vercel" },
    },
  },
  {
    slug: "jira",
    name: "Jira",
    kind: "connection",
    tagline:
      "Search, read, and update Jira work items and Confluence pages through Atlassian's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Jira and Confluence: search, read, create, and update work items and pages through Atlassian's remote MCP server.",
      mcp: { url: "https://mcp.atlassian.com/v2/mcp" },
    },
  },
  {
    slug: "keenable",
    name: "Keenable",
    kind: "connection",
    tagline: "Search the web and fetch pages as clean markdown through Keenable's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Keenable: search the web and fetch pages as clean markdown.",
      mcp: { url: "https://api.keenable.ai/mcp" },
    },
  },
  {
    slug: "klaviyo",
    name: "Klaviyo",
    kind: "connection",
    tagline: "Manage email and SMS marketing: profiles, segments, campaigns, flows, and reporting.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Klaviyo: manage profiles, lists, segments, campaigns, flows, templates, and catalogs, and report on marketing performance.",
      mcp: { url: "https://mcp.klaviyo.com/mcp" },
    },
  },
  {
    slug: "local-falcon",
    name: "Local Falcon",
    kind: "connection",
    tagline: "AI visibility and local search intelligence.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Local Falcon: local search rankings and AI visibility reports.",
      mcp: { url: "https://mcp.localfalcon.com" },
    },
  },
  {
    slug: "make",
    name: "Make",
    kind: "connection",
    tagline: "Run Make scenarios and manage your Make account.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Make: run scenarios and manage automations.",
      mcp: { url: "https://mcp.make.com/v2" },
    },
  },
  {
    slug: "manufact",
    name: "Manufact",
    kind: "connection",
    tagline: "Deploy and monitor MCP servers with Manufact.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Manufact: deploy and monitor MCP servers.",
      mcp: { url: "https://mcp.manufact.com/mcp" },
    },
  },
  {
    slug: "mem0",
    name: "Mem0",
    kind: "connection",
    tagline: "Persistent memory for AI agents and assistants.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Mem0: store and retrieve persistent agent memory.",
      mcp: { url: "https://mcp.mem0.ai/mcp" },
    },
  },
  {
    slug: "miro",
    name: "Miro",
    kind: "connection",
    tagline: "Access and create content on Miro boards.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Miro: read and create content on boards.",
      mcp: { url: "https://mcp.miro.com/" },
    },
  },
  {
    slug: "mixpanel",
    name: "Mixpanel",
    kind: "connection",
    tagline: "Analyze, query, and manage your Mixpanel data.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Mixpanel: analyze, query, and manage analytics data.",
      mcp: { url: "https://mcp.mixpanel.com/mcp" },
    },
  },
  {
    slug: "natural",
    name: "Natural",
    kind: "connection",
    tagline: "Send, request, and manage payments with Natural.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Natural: agentic payments — send and request payments, check balances, and move funds.",
      mcp: { url: "https://mcp.natural.com" },
    },
  },
  {
    slug: "neon",
    name: "Neon",
    kind: "connection",
    tagline: "Manage Neon projects, run queries, and make schema changes.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Neon: manage projects, run queries, and make schema changes.",
      mcp: { url: "https://mcp.neon.tech/mcp" },
    },
  },
  {
    slug: "netlify",
    name: "Netlify",
    kind: "connection",
    tagline: "Create, deploy, manage, and secure websites on Netlify.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Netlify: create, deploy, manage, and secure sites.",
      mcp: { url: "https://mcp.netlify.com/mcp" },
    },
  },
  {
    slug: "oreilly",
    name: "O'Reilly",
    kind: "connection",
    tagline: "Discover O'Reilly's expert learning content.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "O'Reilly: search books, courses, and learning content.",
      mcp: { url: "https://api.oreilly.com/api/content-discovery/v1/mcp/" },
    },
  },
  {
    slug: "parallel",
    name: "Parallel",
    kind: "connection",
    tagline: "Search the web and fetch page content through Parallel's hosted MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Parallel: search the web and fetch page content as LLM-ready excerpts or full Markdown.",
      mcp: { url: "https://mcp.parallel.ai/mcp?tools=web_search,web_fetch" },
    },
  },
  {
    slug: "planetscale",
    name: "PlanetScale",
    kind: "connection",
    tagline: "Authenticated access to your PlanetScale Postgres and MySQL databases.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "PlanetScale: query Postgres and MySQL databases.",
      mcp: { url: "https://mcp.pscale.dev/mcp/planetscale" },
    },
  },
  {
    slug: "posthog",
    name: "PostHog",
    kind: "connection",
    tagline: "Query, analyze, and manage your PostHog insights.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "PostHog: insights, events, and feature flags.",
      mcp: { url: "https://mcp.posthog.com/mcp" },
    },
  },
  {
    slug: "postman",
    name: "Postman",
    kind: "connection",
    tagline: "Give API context to your coding agents with Postman.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Postman: APIs, collections, and workspaces.",
      mcp: { url: "https://mcp.postman.com/minimal" },
    },
  },
  {
    slug: "razorpay",
    name: "Razorpay",
    kind: "connection",
    tagline: "Razorpay payments, settlements, and dashboard data.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Razorpay: payments, settlements, and dashboard data.",
      mcp: { url: "https://mcp.razorpay.com/mcp" },
    },
  },
  {
    slug: "resend",
    name: "Resend",
    kind: "connection",
    tagline:
      "Send email and manage domains, contacts, broadcasts, and inboxes through Resend's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Resend: send and read email, and manage domains, contacts, broadcasts, templates, inboxes, and webhooks.",
      mcp: { url: "https://mcp.resend.com/mcp" },
    },
  },
  {
    slug: "sanity",
    name: "Sanity",
    kind: "connection",
    tagline: "Query and edit Sanity content, inspect schemas, and manage releases.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Sanity: query content with GROQ, edit documents, inspect schemas, and manage releases.",
      mcp: { url: "https://mcp.sanity.io" },
    },
  },
  {
    slug: "search1api",
    name: "Search1API",
    kind: "connection",
    tagline: "Search the live web and news, crawl pages, map sites, and track trending topics.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Search1API: search the live web and news, crawl pages, map sites, and track trending topics.",
      mcp: { url: "https://mcp.search1api.com/mcp" },
    },
  },
  {
    slug: "sentry",
    name: "Sentry",
    kind: "connection",
    tagline: "Search, query, and debug errors intelligently.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Sentry: search, query, and debug errors and issues.",
      mcp: { url: "https://mcp.sentry.dev/mcp" },
    },
  },
  {
    slug: "similarweb",
    name: "Similarweb",
    kind: "connection",
    tagline: "Real-time web, mobile app, and market data.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Similarweb: web traffic, app, and market intelligence data.",
      mcp: { url: "https://mcp.similarweb.com" },
    },
  },
  {
    slug: "shop",
    name: "Shop",
    kind: "connection",
    tagline:
      "Find products, manage carts, orders and delegated budgets, and approve purchases with saved cards.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Shop: find products, manage carts, orders and delegated budgets, and approve purchases with saved cards.",
      mcp: { url: "https://mcp.shop.com" },
    },
  },
  {
    slug: "shopify",
    name: "Shopify",
    kind: "connection",
    tagline: "Search products and manage carts and checkouts on a Shopify storefront.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Search products and build carts and checkouts on a Shopify storefront.",
      mcp: { url: "https://{shop}.myshopify.com/api/ucp/mcp" },
    },
  },
  {
    slug: "specstream",
    name: "SpecStream",
    kind: "connection",
    tagline: "Search the live web and read pages as markdown through SpecStream's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "SpecStream: search the live web and read pages as markdown.",
      mcp: { url: "https://api.specstream.ai/mcp" },
    },
  },
  {
    slug: "stripe",
    name: "Stripe",
    kind: "connection",
    tagline: "Payment processing and financial infrastructure tools.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Stripe: payments, customers, billing, and financial infrastructure.",
      mcp: { url: "https://mcp.stripe.com" },
    },
  },
  {
    slug: "stacktree",
    name: "Stacktree",
    kind: "connection",
    tagline: "Publish and update unlisted HTML pages through Stacktree's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Stacktree: publish HTML pages to unlisted links, update them in place, set optional passcode or email gates, and manage feedback.",
      mcp: { url: "https://api.stacktr.ee/mcp" },
    },
  },
  {
    slug: "supabase",
    name: "Supabase",
    kind: "connection",
    tagline: "Manage databases, authentication, and storage.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Supabase: databases, authentication, and storage.",
      mcp: { url: "https://mcp.supabase.com/mcp" },
    },
  },
  {
    slug: "tavily",
    name: "Tavily",
    kind: "connection",
    tagline: "Search the web, extract page content, crawl sites, and map URLs.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Tavily: search the web, extract page content, crawl sites, and map URLs.",
      mcp: { url: "https://mcp.tavily.com/mcp" },
    },
  },
  {
    slug: "ticket-tailor",
    name: "Ticket Tailor",
    kind: "connection",
    tagline: "Manage tickets, orders, and events with Ticket Tailor.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Ticket Tailor: events, tickets, and orders.",
      mcp: { url: "https://mcp.tickettailor.ai/mcp" },
    },
  },
  {
    slug: "ticktick",
    name: "TickTick",
    kind: "connection",
    tagline: "Search, create, and manage your tasks and habits in TickTick.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "TickTick: tasks, habits, and lists.",
      mcp: { url: "https://mcp.ticktick.com" },
    },
  },
  {
    slug: "tinybird",
    name: "Tinybird",
    kind: "connection",
    tagline: "Query pipes and data sources in your Tinybird Workspace.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Tinybird: query pipes and data sources, and run SQL. A token grants one Workspace, so add a connection per Workspace.",
      mcp: { url: "https://mcp.tinybird.co" },
    },
  },
  {
    slug: "tinyfish",
    name: "TinyFish",
    kind: "connection",
    tagline:
      "Search the web, fetch content, and run browser automation through TinyFish's MCP server.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "TinyFish: search the web, fetch page content, and run browser automation and research.",
      mcp: { url: "https://agent.tinyfish.ai/mcp" },
    },
  },
  {
    slug: "todoist",
    name: "Todoist",
    kind: "connection",
    tagline: "Search, complete, and manage your tasks in Todoist.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Todoist: search, complete, and manage tasks.",
      mcp: { url: "https://ai.todoist.net/mcp" },
    },
  },
  {
    slug: "upstash",
    name: "Upstash",
    kind: "connection",
    tagline: "Manage and query Upstash Redis, QStash, Workflow, Vector, Search, Box, and Blob.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description:
        "Upstash: manage and query Redis, QStash, Workflow, Vector, Search, Box, and Blob resources.",
      mcp: { url: "https://mcp.upstash.com/mcp" },
    },
  },
  {
    slug: "webflow",
    name: "Webflow",
    kind: "connection",
    tagline: "Manage Webflow CMS, pages, assets, and sites.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Webflow: CMS items, pages, assets, and sites.",
      mcp: { url: "https://mcp.webflow.com/mcp" },
    },
  },
  {
    slug: "wix",
    name: "Wix",
    kind: "connection",
    tagline: "Manage and build sites and apps on Wix.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Wix: manage and build sites and apps.",
      mcp: { url: "https://mcp.wix.com/mcp" },
    },
  },
  {
    slug: "zapier",
    name: "Zapier",
    kind: "connection",
    tagline: "Automate workflows across thousands of apps.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Zapier: run and manage automations across apps.",
      mcp: { url: "https://mcp.zapier.com/api/v1/connect" },
    },
  },
  {
    slug: "zomato",
    name: "Zomato",
    kind: "connection",
    tagline: "Online food ordering and delivery through Zomato.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
    connection: {
      description: "Zomato: food ordering and delivery.",
      mcp: { url: "https://mcp-server.zomato.com/mcp" },
    },
  },
  {
    slug: "braintrust",
    name: "Braintrust",
    kind: "instrumentation",
    tagline: "Export AI SDK spans to Braintrust for tracing, evals, and monitoring.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "posthog-instrumentation",
    name: "PostHog",
    kind: "instrumentation",
    tagline: "Send agent traces and generations to PostHog AI Observability.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "sentry-instrumentation",
    name: "Sentry",
    kind: "instrumentation",
    tagline: "Send agent traces to Sentry's OTLP endpoint for tracing and debugging.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "datadog-instrumentation",
    name: "Datadog",
    kind: "instrumentation",
    tagline: "Export agent traces to Datadog APM alongside the rest of your stack.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "honeycomb-instrumentation",
    name: "Honeycomb",
    kind: "instrumentation",
    tagline: "Send OpenTelemetry traces to Honeycomb and query every agent turn.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "arize",
    name: "Arize",
    kind: "instrumentation",
    tagline: "Export traces to Arize AX for LLM observability and evaluation.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "raindrop",
    name: "Raindrop",
    kind: "instrumentation",
    tagline: "Send agent traces to Raindrop to detect and debug AI product issues.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "oodle",
    name: "Oodle",
    kind: "instrumentation",
    tagline: "Send agent traces to Oodle over OpenTelemetry.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "langfuse",
    name: "Langfuse",
    kind: "instrumentation",
    tagline: "Export agent traces to Langfuse over OpenTelemetry for LLM observability and evals.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "langsmith",
    name: "LangSmith",
    kind: "instrumentation",
    tagline: "Send OpenTelemetry agent traces to LangSmith for debugging and evaluation.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "laminar",
    name: "Laminar",
    kind: "instrumentation",
    tagline: "Export OpenTelemetry agent traces to Laminar for LLM tracing and evaluation.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
  {
    slug: "jaeger",
    name: "Jaeger",
    kind: "instrumentation",
    tagline: "Trace your agent with a local or self-hosted Jaeger OTLP backend.",
    surfaces: { scaffoldable: false, registry: true, gallery: true },
  },
];

const BY_SLUG = new Map(INTEGRATIONS.map((entry) => [entry.slug, entry]));

export function getIntegrationEntry(slug: string): IntegrationEntry | undefined {
  return BY_SLUG.get(slug);
}

export function integrationsByKind(kind: IntegrationKind): IntegrationEntry[] {
  return INTEGRATIONS.filter((entry) => entry.kind === kind);
}

export function connectionEntries(): IntegrationEntry[] {
  return integrationsByKind("connection");
}

export function channelEntries(): IntegrationEntry[] {
  return integrationsByKind("channel");
}

export function extensionEntries(): IntegrationEntry[] {
  return integrationsByKind("extension");
}

export function instrumentationEntries(): IntegrationEntry[] {
  return integrationsByKind("instrumentation");
}

export function memoryEntries(): IntegrationEntry[] {
  return integrationsByKind("memory");
}
