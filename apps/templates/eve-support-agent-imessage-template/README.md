# eve Support Agent Template (iMessage & SMS)

A customer support agent built with [eve](https://eve.dev) and [Linq](https://eve.dev/docs/channels/linq) for iMessage and SMS. Customers text your connected number to check order status, receive proactive carrier updates, run policy-gated cancellations and returns, and escalate to a human specialist through the included `/dashboard`.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-imessage-template&project-name=eve-support-agent-imessage&repository-name=eve-support-agent-imessage&demo-title=eve%20Support%20Agent%20%28iMessage%29&demo-description=Customer%20support%20agent%20for%20iMessage%20%26%20SMS%20built%20with%20eve%2C%20with%20policy-gated%20tools%2C%20proactive%20order%20updates%2C%20and%20human%20specialist%20takeover.&env=DASHBOARD_SECRET%2CORDER_WEBHOOK_SECRET&envDescription=Secrets%20that%20protect%20%2Fdashboard%20and%20POST%20%2Feve%2Fv1%2Forders%2Fevents%20in%20production.&envLink=https%3A%2F%2Fgithub.com%2Fvercel%2Feve%2Ftree%2Fmain%2Fapps%2Ftemplates%2Feve-support-agent-imessage-template%23getting-started&connect=%5B%7B%22type%22%3A%22linq%22%2C%22env%22%3A%22LINQ_CONNECTOR%22%2C%22triggers%22%3Atrue%2C%22triggerPath%22%3A%22%2Feve%2Fv1%2Flinq%22%7D%5D&stores=%5B%7B%22type%22%3A%22blob%22%2C%22access%22%3A%22private%22%7D%5D)

Looking for another channel? See [`eve-support-agent-template`](../eve-support-agent-template/README.md), [`eve-support-agent-telegram-template`](../eve-support-agent-telegram-template/README.md), and [`eve-support-agent-web-template`](../eve-support-agent-web-template/README.md).

## Getting started

### Deploy with Vercel

1. Click **Deploy with Vercel** above. The setup flow connects a Linq iMessage/SMS line (`LINQ_CONNECTOR` with webhook triggers at `/eve/v1/linq`), provisions a private Vercel Blob store (`BLOB_READ_WRITE_TOKEN`), and prompts for:
   - `DASHBOARD_SECRET` — password for `/dashboard` (HTTP Basic Auth with any username)
   - `ORDER_WEBHOOK_SECRET` — secret for `POST /eve/v1/orders/events`
2. Open `https://<your-deployment>/dashboard` alongside your Messages app and text your connected Linq number:
   > What's the status of my order? My order ID is FM-1042 for maya@example.com.
3. Change `FM-1042`'s shipping status to **Delivered** in `/dashboard` to trigger a proactive iMessage update, test policy-gated cancels/returns, or report a damaged order to escalate and take over as a human specialist.

### Run locally

```sh
pnpm install
pnpm dev
```

Open `http://localhost:2000/dashboard` and chat in the `eve dev` terminal (no secrets required locally). To run the included eval suite:

```sh
pnpm eval:list
pnpm eval
```

## Integrating with your platform

External commerce, helpdesk, and policy logic sits behind isolated adapters under `agent/lib/`:

- **Commerce:** Replace `agent/lib/orders.ts` with calls to your commerce backend (Shopify, Stripe, Postgres, etc.).
- **Helpdesk / CRM:** Replace `agent/lib/helpdesk.ts` and call `attachSession(sessionId).reply(...)` from your helpdesk webhook to relay specialist replies directly without a model call.
- **Store policy:** Update `agent/lib/policy.ts` (supports sync or `async` checks).
- **Demo UI & backing store:** Delete `agent/channels/home.ts`, `agent/lib/dashboard.ts`, and `agent/lib/demo-store.ts` once your adapters point at real backends.
