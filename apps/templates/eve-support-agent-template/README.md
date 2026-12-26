# eve Support Agent Template

A customer support agent built with [eve](https://eve.dev). It runs out of the box locally with `eve dev`. Hook it up to any out-of-the-box eve channel, including [iMessage](https://eve.dev/docs/channels/photon) / [SMS](https://eve.dev/docs/channels/linq), [email](https://eve.dev/docs/channels/chat-sdk), [Telegram](https://eve.dev/docs/channels/telegram), [Discord](https://eve.dev/docs/channels/discord), [web chat](https://eve.dev/docs/channels/eve), [and more](https://eve.dev/docs/channels).

**Deploy a pre-wired variant on Vercel:**

| Channel                   | Deploy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Template                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **iMessage & SMS (Linq)** | [![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-imessage-template&project-name=eve-support-agent-imessage&repository-name=eve-support-agent-imessage&demo-title=eve%20Support%20Agent%20%28iMessage%29&demo-description=Customer%20support%20agent%20for%20iMessage%20%26%20SMS%20built%20with%20eve%2C%20with%20policy-gated%20tools%2C%20proactive%20order%20updates%2C%20and%20human%20specialist%20takeover.&env=DASHBOARD_SECRET%2CORDER_WEBHOOK_SECRET&envDescription=Secrets%20that%20protect%20%2Fdashboard%20and%20POST%20%2Feve%2Fv1%2Forders%2Fevents%20in%20production.&envLink=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-imessage-template%23getting-started&connect=%5B%7B%22type%22%3A%22linq%22%2C%22env%22%3A%22LINQ_CONNECTOR%22%2C%22triggers%22%3Atrue%2C%22triggerPath%22%3A%22%2Feve%2Fv1%2Flinq%22%7D%5D&stores=%5B%7B%22type%22%3A%22blob%22%2C%22access%22%3A%22private%22%7D%5D) | [`eve-support-agent-imessage-template`](../eve-support-agent-imessage-template/README.md) |
| **Telegram**              | [![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-telegram-template&project-name=eve-support-agent-telegram&repository-name=eve-support-agent-telegram&demo-title=eve%20Support%20Agent%20%28Telegram%29&demo-description=Customer%20support%20agent%20for%20Telegram%20built%20with%20eve%2C%20with%20policy-gated%20tools%2C%20proactive%20order%20updates%2C%20and%20human%20specialist%20takeover.&env=DASHBOARD_SECRET%2CORDER_WEBHOOK_SECRET&envDescription=Secrets%20that%20protect%20%2Fdashboard%20and%20POST%20%2Feve%2Fv1%2Forders%2Fevents%20in%20production.&envLink=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-telegram-template%23getting-started&connect=%5B%7B%22type%22%3A%22telegram%22%2C%22env%22%3A%22TELEGRAM_CONNECTOR%22%2C%22triggers%22%3Atrue%2C%22triggerPath%22%3A%22%2Feve%2Fv1%2Ftelegram%22%7D%5D&stores=%5B%7B%22type%22%3A%22blob%22%2C%22access%22%3A%22private%22%7D%5D) | [`eve-support-agent-telegram-template`](../eve-support-agent-telegram-template/README.md) |
| **Web Chat (Next.js)**    | [![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-web-template&project-name=eve-support-agent-web&repository-name=eve-support-agent-web&demo-title=eve%20Support%20Agent%20%28Web%20Chat%29&demo-description=Customer%20support%20agent%20with%20Next.js%20Web%20Chat%20built%20with%20eve%2C%20with%20policy-gated%20tools%2C%20proactive%20order%20updates%2C%20and%20human%20specialist%20takeover.&env=EVE_CHAT_PASSWORD%2CDASHBOARD_SECRET%2CORDER_WEBHOOK_SECRET&envDescription=Passwords%20and%20secrets%20protecting%20Web%20Chat%2C%20%2Fdashboard%2C%20and%20POST%20%2Feve%2Fv1%2Forders%2Fevents%20in%20production.&envLink=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-web-template%23getting-started&stores=%5B%7B%22type%22%3A%22blob%22%2C%22access%22%3A%22private%22%7D%5D)                                                                                                                   | [`eve-support-agent-web-template`](../eve-support-agent-web-template/README.md)           |

![Fieldmade support threads in iMessage: a proactive delivery update, a policy-gated return with a prepaid label, and a human specialist taking over a damaged-item ticket](.github/imessage.png)

[Watch the demo video](.github/demo.mp4)

## Getting started

### 1. Install, add a channel, and deploy

Install dependencies and try the agent locally first, or go straight to attaching a channel and deploying:

```sh
pnpm install
pnpm dev
```

Add any supported messaging channel and follow the guided setup prompts:

```sh
# iMessage (Photon)
pnpm dlx eve add channel/photon

# iMessage & SMS (Linq)
pnpm dlx eve add channel/linq

# Email (Resend via Chat SDK)
pnpm dlx eve add channel/chat-sdk-resend

# Telegram
pnpm dlx eve add channel/telegram

# Discord
pnpm dlx eve add channel/discord

# Web Chat
pnpm dlx eve add channel/web
```

Deploy to Vercel so your channel webhooks and `/dashboard` are live (or pick a pre-wired **Deploy with Vercel** variant above):

```sh
pnpm exec eve deploy
```

Set `DASHBOARD_SECRET` and `ORDER_WEBHOOK_SECRET` in your Vercel project's environment variables (both fail closed outside `eve dev` — sign in to `/dashboard` using any username with `DASHBOARD_SECRET` as the password), and optionally connect a private [Vercel Blob](https://vercel.com/docs/vercel-blob) store (`BLOB_READ_WRITE_TOKEN`) so demo orders and tickets persist across requests.

### 2. Try it end to end

Open `/dashboard` (`http://localhost:2000/dashboard` locally, or `https://<your-deployment>/dashboard`) alongside your chat channel — text your connected number, message your Telegram or Discord bot, open web chat, or chat in the `eve dev` terminal.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/dashboard-dark.png">
  <img alt="Store Ops Dashboard listing the Fieldmade demo orders with cancel and return eligibility, shipping status, linked support chats, and the escalation queue" src=".github/dashboard-light.png">
</picture>

1. **Start a chat.** Message the agent asking about the status of an order, mentioning an order ID and email from the Orders table. For example:

   > What's the status of my order? My order ID is FM-1042 for maya@example.com.

   Once the agent responds, try changing the order's shipping status to **Delivered** in the dashboard.

   <p>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset=".github/step-status-dark.png">
       <img width="420" align="top" alt="FM-1042's status dropdown in the dashboard with Delivered selected, after which Return Eligible shows Yes" src=".github/step-status-light.png">
     </picture>
     &nbsp;&nbsp;
     <img width="300" align="top" alt="iMessage thread: the customer asks about FM-1042, the agent says it's on hold in Chicago, then messages that it was delivered" src=".github/step-imessage-update.png">
   </p>

2. **Test automated tools.** Ask the agent to cancel your order, or start a return. The agent will refuse requests that go against policy.

   <img width="300" alt="iMessage thread: the customer asks to cancel FM-1042 and the agent explains it was already delivered and offers a return instead" src=".github/step-imessage-cancel.png">

3. **Escalate and take over as a human specialist.** Mention that your order arrived damaged, and that you'd like a replacement. You should see the order appear in the escalation queue — try opening the transcript and sending a reply, which will take over chat from the bot. Mark the ticket resolved to hand back control.

   <picture>
     <source media="(prefers-color-scheme: dark)" srcset=".github/step-takeover-dark.png">
     <img width="520" alt="Escalation SUP-1049 in the dashboard: the customer, eve agent, and specialist messages, with Take over support switched on" src=".github/step-takeover-light.png">
   </picture>

To run the included eval suite:

```sh
pnpm eval:list
pnpm eval
```

## Integrating with your platform

This template ships with a simple mock commerce system and helpdesk/CRM backed by `.eve/support-store.json` locally (or private `@vercel/blob` when `BLOB_READ_WRITE_TOKEN` is set) so you can try every workflow with no external setup. All external state and business rules sit behind four isolated modules, leaving `eve` orchestration (`agent.ts`, `session.ts`, `tools/`, `hooks/`, `channels/orders.ts`) untouched:

- **Commerce:** Replace the functions in `agent/lib/orders.ts` with calls to your commerce backend (Shopify, Stripe, Postgres, etc.).
- **Helpdesk / CRM:** Replace the functions in `agent/lib/helpdesk.ts` and post specialist replies with `attachSession(sessionId).reply(...)` to connect Zendesk, Gorgias, Front, HubSpot, or Linear.
- **Store policy:** Update the cancel and return eligibility rules in `agent/lib/policy.ts` (supports sync or `async` checks).
- **Demo UI & backing store:** Delete `agent/channels/home.ts` and `agent/lib/dashboard.ts` to remove `/dashboard`, and delete `agent/lib/demo-store.ts` once your adapters point at real backends.

In production, `/dashboard` and `/dashboard/*` require `DASHBOARD_SECRET` (HTTP Basic Auth password, `Authorization: Bearer`, or `x-dashboard-secret`) and `POST /eve/v1/orders/events` requires `ORDER_WEBHOOK_SECRET` (`x-order-webhook-secret` or `Authorization: Bearer`) plus a stable `eventId` per event, so retried webhooks are deduplicated; both fail closed outside `eve dev`. Dashboard updates also accept only same-origin JSON requests, so a page on another site can't use a signed-in operator's browser to change or reset the store.

## Functionality out of the box

- **Harness-enforced policy gating:** The agent can only use tools when the verified order qualifies under completely customizable store policy (`list_orders` after verification, `cancel_order` only while unshipped, `request_return` only for eligible delivered orders).
- **Proactive order updates:** The agent automatically updates the user when there are status updates to their order.
- **Human support handoff:** The agent can autonomously escalate to a human, creating a support ticket and relaying support messages to the existing chat.
- **Easily plugs in to existing tools:** Clear seams to plug into your existing CRM or ticketing system, commerce backend, and customer support tools.
- **Skills and evals:** Ensure your agent is knowledgeable and behaves consistently with built-in skills and evals.

## Project structure

```text
agent/
├── agent.ts                   # Agent definition (defaultTools: false, model selection)
├── instructions.md            # Support workflow and channel-agnostic reply style
├── channels/
│   ├── orders.ts              # order.updated subscriptions + /eve/v1/orders/events webhook
│   └── home.ts                # Removable demo Ops Dashboard routes (/, /dashboard)
├── hooks/
│   └── human-takeover.ts      # Cancels independent AI turns during human specialist takeover
├── lib/
│   ├── policy.ts              # Cancel & return eligibility rules (sync or async)
│   ├── orders.ts              # Async commerce adapter (customers, orders, cancel, return, carrier updates)
│   ├── helpdesk.ts            # Async CRM/helpdesk adapter (tickets, replies, human takeover)
│   ├── session.ts             # defineState session verification and ownership helpers
│   ├── order-updates.ts       # Order update prompt & mechanical notice formatting/parsing
│   ├── demo-store.ts          # Removable demo Blob/local-JSON store & Fieldmade seed data
│   └── dashboard.ts           # Removable zero-framework Ops Dashboard HTML/JS
├── skills/
│   ├── refund-policy.md       # Return window, final-sale, and exception rules
│   └── shipping-policy.md     # Carrier delay credit and lost-package rules
└── tools/
    ├── lookup_order.ts        # Order verification and session binding
    ├── list_orders.ts         # Dynamic tool: available after verification
    ├── cancel_order.ts        # Dynamic tool: available only when canCancelOrder passes
    ├── request_return.ts      # Dynamic tool: available only when canReturnOrder passes
    └── escalate_to_human.ts   # Idempotent human escalation ticket creation
evals/
├── evals.config.ts
├── order-verification.eval.ts
├── cancel-policy-gating.eval.ts
├── return-policy-gating.eval.ts
└── escalation-handoff.eval.ts
```
