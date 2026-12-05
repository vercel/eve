# eve Support Agent Template

A customer support agent built with [eve](https://eve.dev). It runs out of the box locally with `eve dev`. Hook it up to any out-of-the-box eve channel — [iMessage](https://eve.dev/docs/channels/photon) / [SMS](https://eve.dev/docs/channels/linq), [email](https://eve.dev/docs/channels/chat-sdk), [Telegram](https://eve.dev/docs/channels/telegram), [Discord](https://eve.dev/docs/channels/discord), [web chat](https://eve.dev/docs/channels/eve), [and more](https://eve.dev/docs/channels) — with a single `eve add channel/<name>` command.

![Fieldmade support threads in iMessage: a proactive delivery update, a policy-gated return with a prepaid label, and a human specialist taking over a damaged-item ticket](.github/imessage.png)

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
pnpm dlx eve add channel/eve
```

Deploy to Vercel so your channel webhooks and `/dashboard` are live:

```sh
pnpm exec eve deploy
```

Set `ORDER_WEBHOOK_SECRET` in your Vercel project's environment variables (required in production for `POST /eve/v1/orders/events`), and optionally connect a private [Vercel Blob](https://vercel.com/docs/vercel-blob) store (`BLOB_READ_WRITE_TOKEN`) so demo orders and tickets persist across requests.

### 2. Try it end to end

Open `/dashboard` (`http://localhost:2000/dashboard` locally, or `https://<your-deployment>/dashboard`) alongside your chat channel — text your connected number, message your Telegram or Discord bot, open web chat, or chat in the `eve dev` terminal.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/dashboard-dark.png">
  <img alt="Store Ops Dashboard listing the Fieldmade demo orders with cancel and return eligibility, shipping status, linked support chats, and the escalation queue" src=".github/dashboard-light.png">
</picture>

1. **Start a chat and watch live status updates:** Message the agent with an order ID and email from the Orders table — for example, _"Can you check on order FM-1042 for maya@example.com and let me know when it gets delivered?"_ Once the agent verifies the order and subscribes, change `FM-1042`'s **Shipping Status** to **Delivered** in the dashboard. The agent automatically pushes the delivery update into your active chat, and `FM-1042` becomes eligible for returns on the next turn.
2. **Test policy-gated self-service tools:** Ask the agent to cancel `FM-1055` (still `processing`, so `cancel_order` is available) or start a return on `FM-1038` (delivered within 30 days, so `request_return` issues `RMA-1038`). Then try requesting a return on `FM-1019` (delivered 47 days ago) or `FM-1049` (final sale) — the harness hides `request_return` and the agent explains why under store policy.
3. **Escalate and take over as a human specialist:** Start a chat as `devon@example.com` and say _"My order FM-1049 arrived damaged — can someone help?"_ Because `FM-1049` is final sale, self-service returns stay locked and the agent creates escalation ticket `SUP-1049`. Click `SUP-1049` in the dashboard's **Escalation Queue** to open the live transcript and send a reply. Replying turns on **Take over support**, relays your message straight into the customer's chat, and pauses independent AI replies until you mark the ticket **Resolved**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/takeover-dark.png">
  <img alt="Escalation SUP-1049 open in the dashboard drawer, showing the customer, eve agent, and specialist messages with Take over support switched on" src=".github/takeover-light.png">
</picture>

To run the included eval suite:

```sh
pnpm eval:list
pnpm eval
```

## Integrating with your platform

This template ships with a simple mock commerce system and helpdesk/CRM backed by `.eve/support-store.json` locally (or private `@vercel/blob` when `BLOB_READ_WRITE_TOKEN` is set) so you can try every workflow with no external setup. All external state and business rules sit behind four isolated modules, leaving `eve` orchestration (`agent.ts`, `session.ts`, `tools/`, `hooks/`, `channels/orders.ts`) untouched:

- **Commerce:** Replace the functions in `agent/lib/orders.ts` with calls to your commerce backend (Shopify, Stripe, Postgres, etc.).
- **Helpdesk / CRM:** Replace the functions in `agent/lib/helpdesk.ts` and update `SPECIALIST_CHANNEL` to connect Zendesk, Gorgias, Front, HubSpot, or Linear.
- **Store policy:** Update the cancel and return eligibility rules in `agent/lib/policy.ts` (supports sync or `async` checks).
- **Demo UI & backing store:** Delete `agent/channels/home.ts` and `agent/lib/dashboard.ts` to remove `/dashboard`, and delete `agent/lib/demo-store.ts` once your adapters point at real backends.

In production, `POST /eve/v1/orders/events` requires `ORDER_WEBHOOK_SECRET` (via `x-order-webhook-secret` or `Authorization: Bearer`) and fails closed when unset outside `eve dev`.

## Functionality out of the box

- **Harness-enforced policy gating:** The agent can only use tools when the verified order qualifies under completely customizable store policy (`list_orders` after verification, `cancel_order` only while unshipped, `request_return` only for eligible delivered orders).
- **Proactive order updates:** The agent automatically updates the user when there are status updates to their order.
- **Human support handoff:** The agent can autonomously escalate to a human, creating a support ticket and relaying support messages to the existing chat.
- **Easily plugs in to existing tools:** Clear seams to plug into your existing CRM or ticketing system, commerce backend, and customer support tools.
- **Skills and evals:** Ensure your agent is knowledgeable and behaves consistently with built-in skills and evals.

## Project structure

```text
agent/
├── agent.ts                   # Dynamic model routing (defaultTools: false, verbatim & takeover relays)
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
│   ├── specialist.ts          # Shared specialist relay & order update prompt formatting/parsing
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
