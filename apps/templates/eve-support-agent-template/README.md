# eve Support Agent Template

A customer support agent built with [eve](https://eve.dev). It runs out of the box locally with `eve dev`. Hook it up to any out-of-the-box eve channel — [iMessage](https://eve.dev/docs/channels/photon) / [SMS](https://eve.dev/docs/channels/linq), [email](https://eve.dev/docs/channels/chat-sdk), [Telegram](https://eve.dev/docs/channels/telegram), [Discord](https://eve.dev/docs/channels/discord), [web chat](https://eve.dev/docs/channels/eve), [and more](https://eve.dev/docs/channels) — with a single `eve add channel/<name>` command.

![Fieldmade support threads in iMessage: a proactive delivery update, a policy-gated return with a prepaid label, and a human specialist taking over a damaged-item ticket](.github/imessage.png)

## Getting started

### 1. Run locally

Install dependencies and start the local dev server:

```sh
pnpm install
pnpm dev
```

Chat with the agent in the `eve dev` terminal while opening `http://localhost:2000/dashboard` (or your `eve dev` port) to manipulate orders and answer escalations.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/dashboard-dark.png">
  <img alt="Store Ops Dashboard listing the Fieldmade demo orders with cancel and return eligibility, shipping status, linked support chats, and the escalation queue" src=".github/dashboard-light.png">
</picture>

Click an escalation to read the customer's conversation and reply as a specialist. Replying turns on **Take over support**, so the agent stops answering on its own until the ticket is resolved.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/takeover-dark.png">
  <img alt="Escalation SUP-1049 open in the dashboard drawer, showing the customer, eve agent, and specialist messages with Take over support switched on" src=".github/takeover-light.png">
</picture>

### 2. Add a channel

Attach any supported messaging channel and follow the guided setup prompts:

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

### 3. Deploy and test end to end

Deploy to Vercel so your channel webhooks and `/dashboard` are live:

```sh
pnpm exec eve deploy
```

Set `ORDER_WEBHOOK_SECRET` in your Vercel project's environment variables (required in production for `POST /eve/v1/orders/events`), and optionally connect a private [Vercel Blob](https://vercel.com/docs/vercel-blob) store (`BLOB_READ_WRITE_TOKEN`) so demo orders and tickets persist across serverless requests.

Once deployed, open `https://<your-deployment>/dashboard` alongside your connected channel (iMessage, Telegram, email, Discord, or web chat) to try order lookups, live carrier delivery updates, policy-gated cancellations and returns, and human takeover end to end.

To run the included eval suite:

```sh
pnpm eval:list
pnpm eval
```

## Demo store data

The template ships with a seeded store (**Fieldmade**) backed by `.eve/support-store.json` locally (or private `@vercel/blob` when `BLOB_READ_WRITE_TOKEN` is set) so you can exercise every workflow with no database setup:

| Order     | Customer     | Email               | Status                                 | Exercises                                                                  |
| --------- | ------------ | ------------------- | -------------------------------------- | -------------------------------------------------------------------------- |
| `FM-1055` | Maya Lin     | `maya@example.com`  | `processing`                           | `cancel_order` dynamically enabled                                         |
| `FM-1042` | Maya Lin     | `maya@example.com`  | `in_transit` (4 business days delayed) | `shipping-policy`, `eve__subscribe`, `cancel_order` hidden                 |
| `FM-1038` | Maya Lin     | `maya@example.com`  | `delivered` (6 days ago)               | `request_return` dynamically enabled (`RMA-1038`)                          |
| `FM-1019` | Devon Brooks | `devon@example.com` | `delivered` (47 days ago)              | `request_return` hidden (outside 30-day window), cross-customer isolation  |
| `FM-1049` | Devon Brooks | `devon@example.com` | `delivered` (4 days ago, final sale)   | `request_return` hidden (final sale), damaged-item escalation (`SUP-1049`) |

### Try proactive shipment updates locally

1. Start `pnpm dev` and ask the agent:
   > "Can you check order FM-1042 for maya@example.com and let me know when it gets delivered?"
2. Once the agent verifies `FM-1042` and subscribes via `eve__subscribe`, trigger a simulated carrier webhook (or change the order's status in `/dashboard`):

```sh
curl -X POST http://localhost:2000/eve/v1/orders/events \
  -H "content-type: application/json" \
  -d '{
    "orderId": "FM-1042",
    "status": "delivered",
    "note": "Delivered — left at front porch"
  }'
```

The update lands in the customer's active conversation, the agent notifies them on whichever channel they used, and `request_return` becomes available for `FM-1042` on the next turn.

`POST /eve/v1/orders/events` fails closed outside `eve dev` when `ORDER_WEBHOOK_SECRET` is unset, and requires a matching `x-order-webhook-secret` (or `Authorization: Bearer`) header in production.

## Adapting to your own store

All external state and business rules sit behind four isolated modules so `eve` orchestration (`agent.ts`, `session.ts`, `tools/`, `hooks/`, `channels/orders.ts`) stays untouched:

1. **Swap policy rules:** Edit `agent/lib/policy.ts` (`canCancelOrder`, `canReturnOrder`). Both functions accept sync or `async` checks, so you can drop in your own eligibility logic or API lookup without editing any tool.
2. **Plug in your commerce backend:** Replace the async functions in `agent/lib/orders.ts` (`findCustomerByEmail/Phone/Id`, `getOrder`, `listOrdersForCustomer`, `cancelOrder`, `createReturn`, `recordCarrierUpdate`) with calls to Shopify, Stripe, or Postgres.
3. **Plug in your helpdesk / CRM:** Replace the async functions in `agent/lib/helpdesk.ts` (`upsertTicket`, `isSessionUnderHumanTakeover`, `onCustomerMessage`, `addSpecialistReply`, `setTicketResolved`, `setTicketHumanTakeover`) and update `SPECIALIST_CHANNEL` to match your Zendesk, Gorgias, Front, HubSpot, or Linear webhook channel.
4. **Remove the demo UI and backing store:** Delete `agent/channels/home.ts` and `agent/lib/dashboard.ts` at any time; delete `agent/lib/demo-store.ts` once `orders.ts` and `helpdesk.ts` talk to your real backends.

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
