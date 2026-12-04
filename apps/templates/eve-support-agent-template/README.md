# eve Support Agent Template

A channel-agnostic customer support agent built with [eve](https://eve.dev). It runs out of the box locally with `eve dev` and plugs into any messaging channel — iMessage/SMS, email, Telegram, or web chat — with a single `eve add channel/<name>` command.

![Three Fieldmade support threads in iMessage: the agent texts a delivery update it subscribed to, cancels and returns orders that qualify under store policy, and hands a damaged-item ticket to a human specialist whose reply goes out verbatim](.github/imessage.png)

## What this template demonstrates

- **Session-bound verification (`defineState`):** `lookup_order` verifies order ownership with order number + email (or trusts verified channel auth attributes when present) and binds the verified customer and active order to durable session state so follow-up turns never need re-verification.
- **Harness-enforced policy gating (`defineDynamic`):** Self-service tools only enter the model's toolset when the verified order qualifies under store policy:
  - `list_orders` appears only after customer verification.
  - `cancel_order` appears only while the active order is still `processing` (unshipped).
  - `request_return` appears only when the active order is `delivered`, within the 30-day return window, has returnable (non-final-sale) items, and has no open return.
- **Proactive order updates (`experimental.subscriptions`):** `agent/channels/orders.ts` exposes an `order.updated` event and a demo webhook (`POST /eve/v1/orders/events`). After verifying an order, the agent can subscribe with `eve__subscribe` (checked by `onSubscribe` against verified session ownership) and deliver live shipment updates back into the customer's existing thread on any channel.
- **Idempotent human handoff, verbatim replies & human takeover (`defineHook`):** `escalate_to_human` creates at most one support ticket per order (`SUP-<number>`) and records the customer's active session. Specialists can reply verbatim from `/dashboard` (routed deterministically in `agent/agent.ts` with `defineDynamic` on `model`), automatically enabling **Take over support** — `agent/hooks/human-takeover.ts` checks `delivery(ctx.view, id).source.channel` on `delivery.consumed` and calls `ctx.cancel(...)` before any model call on customer messages (keeping customer messages recorded in the live transcript while still allowing specialist replies and mechanical `order.updated` status relays) until the specialist marks the ticket **Resolved** or toggles takeover off.
- **Clean production seams & removable Store Ops Dashboard (`/dashboard`):** External dependencies are isolated behind focused async adapters (`agent/lib/orders.ts` for commerce, `agent/lib/helpdesk.ts` for CRM/ticketing, and `agent/lib/policy.ts` for cancel/return eligibility rules). The demo UI (`agent/channels/home.ts`, `agent/lib/dashboard.ts`) and backing store (`agent/lib/demo-store.ts`, private `@vercel/blob` with `.eve/support-store.json` local fallback) can be removed independently.
- **Skills & evals:** Store policies live in `agent/skills/refund-policy.md` and `agent/skills/shipping-policy.md`, with repeatable `eve eval` cases in `evals/`.

## Getting started

Install dependencies and start the local dev server:

```sh
pnpm install
pnpm dev
```

Open `http://localhost:2000/dashboard` (or your `eve dev` port) to manipulate orders and answer escalations while chatting with the agent.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/dashboard-dark.png">
  <img alt="Store Ops Dashboard listing the Fieldmade demo orders with cancel and return eligibility, shipping status, linked support chats, and the escalation queue" src=".github/dashboard-light.png">
</picture>

Click an escalation to read the customer's conversation and reply as a specialist. Replying turns on **Take over support**, so the agent stops answering on its own until the ticket is resolved.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/takeover-dark.png">
  <img alt="Escalation SUP-1049 open in the dashboard drawer, showing the customer, eve agent, and specialist messages with Take over support switched on" src=".github/takeover-light.png">
</picture>

Or run evals:

```sh
pnpm eval:list
pnpm eval
```

## Demo store data

The template ships with an in-memory seeded store (**Fieldmade**) so you can test every workflow with no database setup:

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
2. Once the agent verifies `FM-1042` and subscribes via `eve__subscribe`, trigger a simulated carrier webhook (replace `3000` with your `eve dev` port if different):

```sh
curl -X POST http://localhost:3000/eve/v1/orders/events \
  -H "content-type: application/json" \
  -d '{
    "orderId": "FM-1042",
    "status": "delivered",
    "note": "Delivered — left at front porch"
  }'
```

The update lands in your active conversation, the agent notifies you on whichever channel you used, and `request_return` becomes available for `FM-1042` on the next turn.

Set `ORDER_WEBHOOK_SECRET` in production — `POST /eve/v1/orders/events` fails closed when `ORDER_WEBHOOK_SECRET` is unset outside `eve dev`, and requires a matching `x-order-webhook-secret` (or `Authorization: Bearer`) header.

## Add a channel

Add any supported messaging channel directly to this template:

```sh
# iMessage & SMS (Linq)
pnpm dlx eve add channel/linq

# Email (Resend via Chat SDK)
pnpm dlx eve add channel/chat-sdk-resend

# Telegram
pnpm dlx eve add channel/telegram

# Web Chat UI
pnpm dlx eve add channel/web
```

### Adapting to your own store

All external state and business rules sit behind four isolated modules so `eve` orchestration (`agent.ts`, `session.ts`, `tools/`, `hooks/`, `channels/orders.ts`) stays untouched:

1. **Swap policy rules:** Edit `agent/lib/policy.ts` (`canCancelOrder`, `canReturnOrder`). Both functions accept sync or `async` checks, so you can drop in your own eligibility logic or API lookup without editing any tool.
2. **Plug in your commerce backend:** Replace the async functions in `agent/lib/orders.ts` (`findCustomerByEmail/Phone/Id`, `getOrder`, `listOrdersForCustomer`, `cancelOrder`, `createReturn`, `recordCarrierUpdate`) with calls to Shopify, Stripe, or Postgres.
3. **Plug in your helpdesk / CRM:** Replace the async functions in `agent/lib/helpdesk.ts` (`upsertTicket`, `isSessionUnderHumanTakeover`, `onCustomerMessage`, `addSpecialistReply`, `setTicketResolved`, `setTicketHumanTakeover`) and update `SPECIALIST_CHANNEL` to match your Zendesk, Gorgias, Front, or Linear webhook channel.
4. **Remove the demo UI and backing store:** Delete `agent/channels/home.ts` and `agent/lib/dashboard.ts` at any time; delete `agent/lib/demo-store.ts` once `orders.ts` and `helpdesk.ts` talk to your real backends.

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
