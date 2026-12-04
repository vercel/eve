---
issue: TBD
status: proposed
last_updated: "2026-12-04"
---

# Unifying durable webhook ingress and local subscriptions

> **AI status:** Written entirely by AI; human review pending.

## Problem

eve currently has two separate inbound event paths:

1. **Channels (`defineChannel`)** — built for conversations, plus `experimental.subscriptions`
   (`catalog`, `onSubscribe`, `onEvent`, `emit`) so active sessions can watch scoped events via
   `eve__subscribe`. A route-only channel can accept a one-way webhook (Stripe, PagerDuty, internal
   event buses), but its route runs inside the HTTP request with no durable ingestion boundary, no
   delivery deduplication, and no default send idempotency.
2. **MCP connection events (`experimental.events` on `defineMcpClientConnection`)** — mounts
   `/eve/v1/hooks/:connectionName`, verifies deliveries synchronously, and dispatches durably via
   `runtime/subscriptions` (`sources/connection.ts`). Today it only supports Connect-managed
   upstream MCP subscriptions (`events/subscribe`) and cannot receive static webhooks or drive
   `eve__subscribe` for OpenAPI/MCP services such as Jira or Stripe.

Vercel Connect also exposes two distinct webhook protocols:

- **Connector Triggers (`connect.vercel.com/trigger/{connectorId}`)** — available on native
  connectors and generic `oauth`/`api-key` registry triggers (Jira, Stripe, Twilio, X, Telegram,
  GitHub, Linear). Connect verifies the provider signature over raw bytes, answers handshakes, and
  forwards the raw provider payload + allowlisted headers to a project path with a same-environment
  Vercel OIDC bearer token.
- **MCP Event Subscriptions (`mcp-events/`)** — per-subscription upstream watches delivering the
  normalized `McpEventDelivery` envelope verified with `verifyMcpEvent(request, { path })`.

Instead of adding a third webhook-only connection protocol (`defineWebhookConnection`), this plan
unifies durable webhook ingress, event shapes, and local `eve__subscribe` fan-out across channels
and connections—all under `experimental` until the unified model graduates.

## Unified model

### 1. One ingress contract and one event shape

Every durable webhook receiver shares one `EventOccurrence` shape and one `verify` contract:

```ts
export type WebhookMethod = "POST" | "GET";

export interface EventOccurrence {
  readonly id: string;
  readonly name: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly timestamp?: string;
  /** Optional verified principal derived by `verify`; defaults to `appAuth`. */
  readonly auth?: SessionAuthContext | null;
}

export type VerifyWebhookResult =
  | { readonly ok: true; readonly occurrence: EventOccurrence }
  | { readonly ok: true; readonly occurrences: readonly EventOccurrence[] }
  | { readonly ok: true; readonly respond: Response }
  | { readonly ok: false; readonly status?: 400 | 401 | 403 };
```

Distinct callback names prevent overloading `onEvent` across incompatible return types:

- **`handle`** — source-level durable webhook handler receiving
  `{ sourceName, occurrence, auth, appAuth, to, attachSession, emit? }` and returning `void`.
- **`subscriptions.onEvent`** — per-subscriber formatter receiving
  `{ auth, sessionId, event, subscription }` and returning `string | null` for `eve__subscribe`.

### 2. Standalone webhooks: `WEBHOOK()` on `defineChannel`

Services without an MCP server or OpenAPI spec (Stripe with a hand-written SDK tool, PagerDuty,
internal event buses) use `WEBHOOK(path, { methods?, verify, handle })` from
`eve/experimental/channels` inside `defineChannel`:

```ts title="agent/channels/stripe.ts"
import { defineChannel } from "eve/channels";
import { WEBHOOK } from "eve/experimental/channels";
import slack from "./slack";

export default defineChannel({
  routes: [
    WEBHOOK("/eve/v1/stripe", {
      async verify(request) {
        const event = await verifyStripeSignature(request);
        if (!event) return { ok: false, status: 401 };
        return {
          ok: true,
          occurrence: {
            id: event.id,
            name: event.type,
            timestamp: new Date(event.created * 1000).toISOString(),
            data: event.data.object,
          },
        };
      },
      async handle({ occurrence, to, appAuth }) {
        if (occurrence.name !== "invoice.payment_failed") return;
        await to(slack, { channelId: "C0123ABC" }).send(
          `Invoice payment failed for ${String(occurrence.data.customer)}.`,
          { auth: appAuth },
        );
      },
    }),
  ],
});
```

`WEBHOOK` expands into ordinary `HttpRouteDefinition` entries inside `channelRoutes`, inheriting
route planning, CORS, preflight, Connect metadata, and `experimental.subscriptions.emit`.

### 3. Service connections: `local | upstream` subscriptions + durable webhooks

`SubscriptionSource` generalizes from `channel | connection` to **`local | upstream`**:

- **`local`** — eve-indexed fan-out via `subscriptionKeyWorkflow` (`catalog`, `onSubscribe?`,
  `onEvent`, `emit`). Available on both `defineChannel` and static MCP/OpenAPI connections.
- **`upstream`** — Connect-managed MCP subscriptions (`open`, `close`, `onGap`, `onTerminated`).

A static MCP or OpenAPI connection can opt into `experimental.webhooks` with `verify` (or
declarative `trigger: "connect"` + `parse`), an optional source-level `handle`, and optional local
`subscriptions` (`catalog`, `onSubscribe?`, `onEvent`) so sessions can run `eve__subscribe` against
that connection directly:

```ts title="agent/connections/jira.ts"
import { connect } from "@vercel/connect/eve";
import { defineOpenAPIConnection } from "eve/connections";
import { z } from "zod";
import slack from "../channels/slack";

export default defineOpenAPIConnection({
  spec: "https://developer.atlassian.com/cloud/jira/platform/swagger-v3.v3.json",
  baseUrl: "https://api.atlassian.com/ex/jira/<cloudId>",
  description: "Jira issues and project workflows.",
  auth: connect({ connector: "jira/ops", service: "jira", principalType: "app" }),
  experimental: {
    webhooks: {
      trigger: "connect",
      async parse(request) {
        const body = await request.json();
        return {
          ok: true,
          occurrence: {
            id: request.headers.get("x-atlassian-webhook-identifier") ?? String(body.timestamp),
            name: body.webhookEvent,
            data: body,
          },
        };
      },
      subscriptions: {
        catalog: [
          {
            name: "jira:issue_updated",
            description: "A Jira issue changed.",
            inputSchema: z.strictObject({ project: z.string() }),
          },
        ],
        onEvent: ({ event }) => `Jira ${event.name}: ${JSON.stringify(event.data)}`,
      },
      async handle({ occurrence, to, appAuth, emit }) {
        const project = String(occurrence.data.issue?.fields?.project?.key ?? "");
        if (occurrence.name === "jira:issue_updated" && project) {
          await emit?.(
            "jira:issue_updated",
            { project },
            { id: occurrence.id, data: occurrence.data },
          );
        }
        if (occurrence.name === "jira:issue_created") {
          await to(slack, { channelId: "C0123ABC" }).send(
            `New Jira issue: ${JSON.stringify(occurrence.data)}`,
            { auth: appAuth },
          );
        }
      },
    },
  },
});
```

## Architecture and data flow

```text
HTTP request ──▶ channel WEBHOOK(path) OR connection /eve/v1/hooks/:connectionName
                     │
                     ├─ [Sync on route] verify(request, ctx)  (or Connect OIDC + parse)
                     │    ├─ { ok: false, status } ──▶ 401 (or 400/403)
                     │    ├─ { ok: true, respond } ──▶ return Response directly (no workflow)
                     │    └─ { ok: true, occurrence | occurrences } (max 100)
                     │         └─ webhooks.enqueueBatch(batch) ──▶ 202 (single atomic start)
                     │
                     └─ webhookDeliveryWorkflow ("use workflow")
                          └─ per occurrence in batch:
                               ├─ claimHookOwnership(eve:webhook-delivery:<source>:<hash(id)>)
                               │    └─ conflict ──▶ skip duplicate delivery
                               └─ dispatchWebhookOccurrenceStep ("use step")
                                    └─ handle({ sourceName, occurrence, auth, appAuth, to, attachSession, emit? })
                                         ├─ to(channel, target).send(...)  (auto default idempotencyKey)
                                         └─ emit(event, scope, occurrence) ──▶ subscriptionKeyWorkflow (local fan-out)
```

## Semantics and invariants

- **Atomic batch enqueueing.** One HTTP request starts one `webhookDeliveryWorkflow` run containing
  all verified occurrences (capped at 100; oversized batches return `400`). A host failure either
  enqueues the entire batch (`202`) or enqueues nothing (`503`).
- **Delivery deduplication.** `webhookDeliveryWorkflow` claims a per-occurrence hook keyed on
  `(sourceKind, sourceName, occurrence.id)` and holds it for a bounded dedupe window (in-process
  dev uses a bounded 256-ID set per source), preventing provider retries from re-running `handle`.
- **Deterministic send idempotency.** `to().send()` and `attachSession().send()` default
  `idempotencyKey` from `(source, occurrence.id, targetScope, callIndex)`—without hashing rendered
  message text—so retries that interpolate dynamic values (such as timestamps) still deduplicate.
- **Declarative Connect trigger verification.** `trigger: "connect"` is a static config field, not a
  symbol on a function, so wrapping `parse` never drops the route from `vercel-connect-manifest.json`.
  Declaring `trigger: "connect"` without a static `connect()` `auth` provider fails at compile time.
- **Unified trigger route prefixing.** `external-resources.ts` uses one shared path-prefix joiner
  for both channels and Connect-triggered connections.
- **Managed MCP `to()` held.** Upstream MCP subscriptions already retire when their originating
  session ends (`#6638`); exposing `to()` with `binding.auth` before subscribe-time target capture
  risks leaking a user-authed session into a shared channel. Managed MCP callbacks receive default
  `idempotencyKey` on `attachSession().send()` only until Phase 2 adds target capture.

## Deferred

- **Headless fire-and-forget `run()`** on `WebhookHandleContext` (with `requestInput: false`).
- **Dynamic connections and subagents** remain out of scope for static webhook receivers.
- **Graduating out of `experimental`** alongside `defineDynamicSchedules`-style `approval`,
  creator `auth` re-resolution, and subscribe-time target capture for upstream subscriptions.
