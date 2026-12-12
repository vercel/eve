# eve Support Agent Template (Web Chat)

A customer support agent built with [eve](https://eve.dev) and a Next.js [Web Chat](https://eve.dev/docs/channels/eve) interface. Customers chat directly in the browser to check order status, receive proactive carrier updates, run policy-gated cancellations and returns, and escalate to a human specialist through the included `/dashboard`.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-web-template&project-name=eve-support-agent-web&repository-name=eve-support-agent-web&demo-title=eve%20Support%20Agent%20%28Web%20Chat%29&demo-description=Customer%20support%20agent%20with%20Next.js%20Web%20Chat%20built%20with%20eve%2C%20with%20policy-gated%20tools%2C%20proactive%20order%20updates%2C%20and%20human%20specialist%20takeover.&env=EVE_CHAT_PASSWORD%2CDASHBOARD_SECRET%2CORDER_WEBHOOK_SECRET&envDescription=Passwords%20and%20secrets%20protecting%20Web%20Chat%2C%20%2Fdashboard%2C%20and%20POST%20%2Feve%2Fv1%2Forders%2Fevents%20in%20production.&envLink=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-web-template%23getting-started&stores=%5B%7B%22type%22%3A%22blob%22%2C%22access%22%3A%22private%22%7D%5D)

Looking for another channel? See [`eve-support-agent-template`](../eve-support-agent-template/README.md), [`eve-support-agent-imessage-template`](../eve-support-agent-imessage-template/README.md), and [`eve-support-agent-telegram-template`](../eve-support-agent-telegram-template/README.md).

## Getting started

### Deploy with Vercel

1. Click **Deploy with Vercel** above. The setup flow provisions a private Vercel Blob store (`BLOB_READ_WRITE_TOKEN`) and prompts for:
   - `EVE_CHAT_PASSWORD` — password protecting Web Chat in production (replace with your own customer auth in `agent/channels/eve.ts` and `apps/web/proxy.ts` when integrating)
   - `DASHBOARD_SECRET` — password for `/dashboard` (HTTP Basic Auth with any username)
   - `ORDER_WEBHOOK_SECRET` — secret for `POST /eve/v1/orders/events`
2. Open your deployed site (`/`) in one tab and `/dashboard` in another, then ask about an order:
   > What's the status of my order? My order ID is FM-1042 for maya@example.com.
3. Change `FM-1042`'s shipping status to **Delivered** in `/dashboard` to trigger a proactive update in the open chat, test policy-gated cancels/returns, or report a damaged order to escalate and take over as a human specialist.

### Run locally

Requires Node.js 26, pnpm, and the [Vercel CLI](https://vercel.com/docs/cli) (59.16.0 or newer).

```sh
pnpm install
pnpm dev
```

`pnpm dev` runs `vercel dev --local` to serve both Web Chat (`/`) and the eve agent (`/eve/v1/*`, `/dashboard`) on one local origin without requiring secrets. To run the included eval suite:

```sh
pnpm eval:list
pnpm eval
```

## Integrating with your platform

External commerce, helpdesk, and policy logic sits behind isolated adapters under `agent/lib/`:

- **Commerce:** Replace `agent/lib/orders.ts` with calls to your commerce backend (Shopify, Stripe, Postgres, etc.).
- **Helpdesk / CRM:** Replace `agent/lib/helpdesk.ts` and call `attachSession(sessionId).reply(...)` from your helpdesk webhook to relay specialist replies directly without a model call.
- **Store policy:** Update `agent/lib/policy.ts` (supports sync or `async` checks).
- **Customer auth:** Replace `apps/web/lib/password-auth.ts` and `agent/channels/eve.ts` with your app's customer authentication so verified customer identity flows in automatically via `ctx.session.auth`.
- **Demo UI & backing store:** Delete `agent/channels/home.ts`, `agent/lib/dashboard.ts`, and `agent/lib/demo-store.ts` once your adapters point at real backends.
