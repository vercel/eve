---
issue: TBD
status: proposed
last_updated: "2026-12-04"
---

# Generalizing connection events for service webhooks

> **AI status:** Written entirely by AI; human review pending.

## Problem

eve currently has two ways to receive inbound HTTP events:

1. **Channels (`defineChannel`)** — built for conversations (`from(address)`, continuation tokens,
   reply delivery, `audience`, `space`, `turnPolicy`, HITL, sign-ins). A route-only channel can
   accept a webhook and call `ctx.to(...)`, or opt into `experimental.subscriptions` (`catalog`,
   `onSubscribe`, `onEvent`, `emit`) so active sessions can subscribe to scoped channel events via
   `eve__subscribe`. Neither gives one-way service webhooks a dedicated durable ingestion boundary,
   automatic delivery idempotency, or a tie to a connection's credentials and Vercel Connect
   manifest.
2. **MCP connection events (`experimental.events` on `defineMcpClientConnection`)** — mounts
   `/eve/v1/hooks/:connectionName`, verifies inbound deliveries synchronously, and dispatches
   callbacks durably through `runtime/subscriptions` (`sources/connection.ts`) with `deliveryId`
   and tracing. Today it only supports Connect-managed dynamic MCP subscriptions, rejects OpenAPI
   and webhook-only services, and gives callbacks only `attachSession(sessionId)` (which fails once
   the originating session ends).

Most real-world service webhooks — Stripe billing events, Jira issues, Datadog monitors, Sentry
alerts, PagerDuty incidents — are one-way service events, not conversational channels, and many are
configured statically rather than subscribed per session by a model.

Vercel Connect also exposes two distinct webhook protocols that eve must fit cleanly:

- **Connector Triggers (`connect.vercel.com/trigger/{connectorId}`)** — available on native
  connectors and generic `oauth`/`api-key` presets via Connect's registry triggers (including Jira,
  Stripe, Twilio, X, Telegram, GitHub, and Linear). Connect verifies the provider signature over raw
  bytes, answers provider handshakes, and forwards the raw provider payload plus allowlisted headers
  to a project destination path with a same-environment Vercel OIDC `Authorization: Bearer` token.
  `vercel-connect-manifest.json` (`ConnectRequirement`) already declares `triggers: [{ path }]`,
  though eve currently emits trigger routes only for channels.
- **MCP Event Subscriptions (`mcp-events/`)** — per-subscription watches managed by Connect that
  deliver a normalized `McpEventDelivery` envelope verified with `verifyMcpEvent(request, { path })`.

Rather than stretching `defineChannel` for one-way service webhooks or inventing a parallel
top-level `agent/` directory, this plan generalizes `agent/connections/` events so static service
webhooks (direct or Connect-triggered) and managed event subscriptions share one receiver path and
one durable delivery pipeline.

## Authoring API

### 1. Three connection definitions, one `events` concept

`events` is supported on static root-agent connections authored with:

- `defineMcpClientConnection` — accepts either **managed** `events` (existing Connect MCP
  subscriptions, no `verify`) or **static** `events` (with `verify`).
- `defineOpenAPIConnection` — accepts **static** `events` (with `verify`).
- `defineWebhookConnection` _(new, exported from `eve/connections`)_ — protocol-named factory for
  services that have neither an MCP server nor an OpenAPI spec (or where tools are written manually
  with an SDK). It registers no tools in `eve__search`, takes optional `description` and `auth`, and
  requires static `events`.

```ts title="agent/connections/stripe.ts"
import { defineWebhookConnection } from "eve/connections";
import slack from "../channels/slack";

export default defineWebhookConnection({
  events: {
    async verify(request) {
      const event = await verifyStripeSignature(request);
      if (!event) return { ok: false, status: 401 };
      return {
        ok: true,
        delivery: {
          deliveryId: event.id,
          name: event.type,
          timestamp: new Date(event.created * 1000).toISOString(),
          data: event.data.object,
        },
      };
    },
    async onEvent({ event, to, appAuth }) {
      if (event.name !== "invoice.payment_failed") return;
      await to(slack, { channelId: "C0123ABC" }).send(
        `Invoice payment failed for ${event.data.customer}.`,
        { auth: appAuth },
      );
    },
  },
});
```

For Connect-triggered services (such as Jira via OpenAPI or a webhook-only connection), a Connect
trigger helper verifies the forwarded same-environment Vercel OIDC token so authors only parse the
forwarded provider payload, and declares the trigger path for `vercel-connect-manifest.json`:

```ts title="agent/connections/jira.ts"
import { connect, connectTrigger } from "@vercel/connect/eve";
import { defineOpenAPIConnection } from "eve/connections";
import slack from "../channels/slack";

export default defineOpenAPIConnection({
  spec: "https://developer.atlassian.com/cloud/jira/platform/swagger-v3.v3.json",
  baseUrl: "https://api.atlassian.com/ex/jira/<cloudId>",
  description: "Jira issues and project workflows.",
  auth: connect({ connector: "jira/ops", service: "jira", principalType: "app" }),
  events: {
    verify: connectTrigger(async (request) => {
      const body = await request.json();
      return {
        ok: true,
        delivery: {
          deliveryId: request.headers.get("x-atlassian-webhook-identifier") ?? body.timestamp,
          name: body.webhookEvent,
          data: body,
        },
      };
    }),
    async onEvent({ event, to, appAuth }) {
      if (event.name !== "jira:issue_created") return;
      await to(slack, { channelId: "C0123ABC" }).send(
        `New Jira issue ${event.data.issue?.key}: ${event.data.issue?.fields?.summary}`,
        { auth: appAuth },
      );
    },
  },
});
```

### 2. Type-level separation of static vs. managed events

Static and managed event definitions are distinct types discriminated by `verify`, so static
webhooks never expose an always-undefined `origin` or inapplicable stream-control callbacks:

```ts
export type ConnectionEventMethod = "POST" | "GET";

export interface InboundConnectionEvent {
  readonly deliveryId: string;
  readonly name: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly eventId?: string;
  readonly timestamp?: string;
  /** Optional verified principal derived by `verify`; defaults to `appAuth` when omitted. */
  readonly auth?: SessionAuthContext | null;
}

export type VerifyConnectionEventResult =
  | { readonly ok: true; readonly delivery: InboundConnectionEvent }
  | { readonly ok: true; readonly deliveries: readonly InboundConnectionEvent[] }
  | { readonly ok: true; readonly respond: Response }
  | { readonly ok: false; readonly status?: 400 | 401 | 403 };

export interface VerifyConnectionEventContext {
  readonly connectionName: string;
  readonly path: string;
  readonly requestIp: string | null;
}

export interface StaticConnectionEventContext {
  readonly connectionName: string;
  readonly deliveryId: string;
  /** Verified delivery auth from `verify`, falling back to `appAuth`. */
  readonly auth: SessionAuthContext | null;
  /** Framework-built service principal for this connection. */
  readonly appAuth: SessionAuthContext;
  readonly to: CrossChannelToFn;
  readonly attachSession: (sessionId: string) => Session;
}

export interface StaticConnectionEvents {
  /** Defaults to `["POST"]`. Add `"GET"` for providers with GET verification challenges. */
  readonly methods?: readonly ConnectionEventMethod[];
  /** Runs synchronously on the HTTP route before any durable workflow starts. */
  readonly verify: (
    request: Request,
    ctx: VerifyConnectionEventContext,
  ) => VerifyConnectionEventResult | PromiseLike<VerifyConnectionEventResult>;
  readonly onEvent: (
    input: StaticConnectionEventContext & { readonly event: ConnectionEvent },
  ) => void | PromiseLike<void>;
}
```

Managed `ConnectionEvents` (existing MCP subscriptions) keeps `origin`, `deliveryId`, `auth`,
`attachSession`, `onEvent`, `onGap`, and `onTerminated`, and gains `to: CrossChannelToFn` so
long-lived watches can hand work to a channel even after the originating session ends.

## Architecture and data flow

```text
HTTP request ──▶ /eve/v1/hooks/:connectionName (methods: POST, optional GET)
                     │
                     ├─ Managed mode (Connect MCP events backend)
                     │    └─ backend.verify(req, { path }) ──▶ owners.deliver(bindingId, ...)
                     │         ├─ watch missing / ended ──▶ 410
                     │         └─ active watch ──▶ subscriptionDeliveryWorkflow ──▶ 202
                     │
                     └─ Static mode (authored verify / connectTrigger)
                          └─ verify(req, ctx)
                               ├─ { ok: false, status } ──▶ 401 (or 400/403)
                               ├─ { ok: true, respond } ──▶ return Response directly (no workflow)
                               └─ { ok: true, delivery | deliveries }
                                    └─ for each delivery: start staticConnectionEventDeliveryWorkflow
                                    └─ return 202

Durable delivery step ("use step")
  ├─ Managed (sources/connection.ts): validates binding + principal, invokes onEvent / onGap / onTerminated
  └─ Static  (static-delivery.ts):    resolves connection, sets AuthKey, invokes onEvent
  (both provide `to` and `attachSession` with auto-derived default `idempotencyKey`)
```

### Route mounting and Connect manifest

- **Nitro routes (`host-routes.ts`, `routes/connection-events.ts`):** Every static connection with
  `events` (regardless of protocol: `"mcp"`, `"openapi"`, or `"webhook"`) mounts
  `/eve/v1/hooks/:connectionName` for its configured `methods` (default `["POST"]`). Unsupported
  methods return `405` with `Allow`.
- **External resources (`external-resources.ts`):** When a Connect-backed connection declares
  Connect-triggered static events, `buildExternalResourcesSnapshot` attaches its public hook path
  (`${publicRoutePrefix ?? ""}/eve/v1/hooks/${connectionName}`) to the `ExternalConnectionResource`
  so `@vercel/connect/manifest` emits it in `ConnectRequirement.triggers`.
- **Tool catalog (`registry.ts`):** Connections with `protocol: "webhook"` are excluded from model
  tool discovery (`eve__search` / `eve__tool`) and require no outbound client or `url`.

## Semantics and invariants

- **Synchronous verify, durable dispatch.** `verify` runs inside the HTTP route on the raw,
  unconsumed `Request`. Signature checks, payload parsing, and provider handshakes (`respond`)
  complete before a workflow starts. Invalid deliveries never enqueue durable work; handshake
  responses never invoke `onEvent`.
- **Batch deliveries fan out independently.** Returning `{ ok: true, deliveries }` starts one
  durable delivery workflow per item (bounded to a maximum batch size, e.g., 100 items, to bound
  request-driven work; oversized batches fail with `400`). An empty `deliveries: []` acknowledges
  with `202` and starts no workflow.
- **At-least-once delivery with automatic send idempotency.** Callbacks can run concurrently, out of
  order, and more than once. Inside `onEvent`, `to(channel, target).send(...)` and
  `attachSession(sessionId).send(...)` automatically default `idempotencyKey` to a deterministic
  hash of `(connectionName, deliveryId, target, message digest, call index)` when the caller omits
  one—matching `defineDynamicSchedules`—so retried deliveries do not start duplicate turns.
  `deliveryId` remains available for deduplicating external side effects.
- **Auth boundary.** For static webhooks, `appAuth` is a framework-owned service principal
  (`authenticator: "connection-events"`, `principalType: "service"`,
  `principalId: connectionName`). `verify` may return an explicit `auth` derived from verified
  sender/tenant credentials; otherwise `onEvent` receives `auth = appAuth`. Unverified payload
  fields must never be trusted as caller identity.
- **Connect trigger verification boundary.** `connectTrigger` verifies the same-environment Vercel
  OIDC bearer token (failing closed when project/environment vars are absent and rejecting exchanged
  tokens with an `act` claim, matching `createConnectWebhookVerifier`) before invoking the author's
  `parse` callback.
- **Tracing.** `traceConnectionEventRequest` and `withConnectionEventSpan` cover both static and
  managed deliveries, recording `connectionName`, `deliveryId`, mode (`static` vs. `managed`), and
  propagating trace context from the HTTP receiver into the durable step.
- **Observability and errors.** Unhandled exceptions in `verify` return `503` with `Retry-After: 5`
  (except explicit verification failures returning `401`) and log sanitized errors without secrets or
  raw request bodies.

## Scope boundaries and phased rollout

### Phase 1 (this proposal)

- Add `to(channel, target)` and default `idempotencyKey` derivation to `ConnectionEventContext`.
- Generalize `connectionEventDeliveryWorkflow` and `dispatchConnectionEventStep` to accept both
  `managed` and `static` delivery payloads.
- Add `StaticConnectionEvents` (`methods`, `verify`, `onEvent`) to `defineMcpClientConnection`,
  `defineOpenAPIConnection`, and the new `defineWebhookConnection`.
- Emit connection trigger paths into `vercel-connect-manifest.json` and pair with a `connectTrigger`
  helper in `@vercel/connect/eve`.

### Explicitly deferred

- **Headless fire-and-forget `run()` on `ConnectionEventContext`:** Phase 1 exposes `to()` and
  `attachSession()`. Adding a channel-less `run(message, options)` (with `capabilities: { requestInput: false }`) is an additive follow-up once real static-webhook usage validates the need.
- **Dynamic connections and subagents:** `defineDynamic` connections and local subagent connections
  continue to reject `events` because `/eve/v1/hooks/:connectionName` and its `verify` handler are
  bound statically at build time.
- **Managed subscriptions graduation (Phase 2):** Before removing `experimental` from managed
  subscriptions and expanding beyond MCP `events/list` (e.g., to non-MCP dynamic subscription
  providers), align managed subscriptions with `defineDynamicSchedules`:
  1. Configurable `approval` policies for subscribe/unsubscribe actions.
  2. Creator `auth` re-resolution on delivery so revoked principals do not keep triggering turns for
     up to 365 days.
  3. Optional subscribe-time context capture (e.g., destination channel/thread) so `onEvent` can
     route via `to()` after the originating session ends.
  4. A provider-neutral `ConnectionEventsProvider` abstraction decoupling `actions.ts` from MCP's
     `events/list`.
