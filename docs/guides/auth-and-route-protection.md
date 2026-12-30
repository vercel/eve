---
title: "Authentication"
description: "Secure your agent's HTTP routes with an ordered auth walk, verifier helpers, and connection OAuth via Vercel Connect."
related:
  - /docs/concepts/security-model
  - /docs/connections
  - /docs/patterns/multi-tenant-auth
  - /docs/guides/deployment
---

eve has two independent auth systems:

- **Route auth** (inbound) decides who can reach your agent's HTTP routes. It runs at the channel layer, before any model work.
- **Tool and connection auth** (outbound) signs your agent in to an external service that a tool or connection calls, like an OAuth MCP server.

## Route auth

The route-auth policy lives on `eveChannel()` in `agent/channels/eve.ts` and guards these routes:

- `GET /eve/v1/info` (also requires an operator caller or `allowAgentInfo: true`)
- `POST /eve/v1/session` (`stubs` also requires `allowToolStubs: true`; `forwardedPrincipal` requires `trustedForwarders`)
- `POST /eve/v1/session/:sessionId` (`forwardedPrincipal` also requires `trustedForwarders`)
- `POST /eve/v1/session/:sessionId/{cancel,compact,clear,end,reset}`
- `GET /eve/v1/session/:sessionId/stubs` (also requires `allowToolStubs: true`)
- `GET /eve/v1/session/:sessionId/stream`
- `GET /eve/v1/session/:sessionId/descendants/stream`
- `GET /eve/v1/session/:parentSessionId/subagents/:callId/:childSessionId/stream`

Routes that name a session also serve only that session's members; see [Session access](../channels/eve#session-access) for who they are and how `sessionAccess` admits others.

eve fails closed: production traffic is rejected unless an authenticator accepts it, and anonymous access requires an explicit `none()`.

These `eveChannel()` routes skip the `auth` walk:

| Methods                                 | Path                                                   | Guard               | Purpose                                         |
| --------------------------------------- | ------------------------------------------------------ | ------------------- | ----------------------------------------------- |
| `GET`, `HEAD`                           | `/eve/v1/health`                                       | Public              | Liveness probe for load balancers and monitors  |
| `GET`, `POST`                           | `/eve/v1/connections/:name/callback/:attemptId/:token` | Path token          | Connection sign-in callback                     |
| `GET`, `POST`                           | `/eve/v1/connections/:name/callback/:token`            | None (always `410`) | Reject expired connection sign-in callback URLs |
| `POST`                                  | `/eve/v1/callback/:token`                              | Path token          | Remote subagent reply or input-request callback |
| `GET`, `POST`, `PUT`, `PATCH`, `DELETE` | `/.well-known/workflow/v1/webhook/:token`              | Path token          | Workflow tool webhook from `createWebhook()`    |

The path-token routes validate `:token` against an active callback or webhook target and return `404` when none matches; on connection sign-in callbacks, the session ignores requests whose `:name` and `:attemptId` don't match an open sign-in attempt even while the session is active. `GET` and `POST /eve/v1/connections/:name/callback/:token` always return `410` without reading or changing session state. Replacing `agent/channels/eve.ts` with `defineChannel(...)` or `disableRoute()` replaces or removes the health, info, callback, and workflow webhook routes along with the session routes (which also disables connection sign-in callbacks, remote subagent callbacks, and workflow tool webhooks). See [HTTP channel routes](../channels/eve#routes) for the complete route list.

```ts title="agent/channels/eve.ts"
import { eveChannel } from "eve/channels/eve";
import { localDev, vercelOidc } from "eve/channels/auth";

export default eveChannel({
  auth: [vercelOidc(), localDev()],
});
```

`vercelOidc()` is a convenience for Vercel-hosted agents and Vercel-to-Vercel callers, not a requirement. If your app already has users, sessions, API keys, or an identity provider, put a custom `AuthFn` for it in the `auth` walk instead.

## The ordered auth walk

`auth` takes a single `AuthFn` or an array that eve walks in order. Each entry has one of three outcomes:

| Entry                        | Result                                 |
| ---------------------------- | -------------------------------------- |
| Returns `SessionAuthContext` | Accepts the request and stops the walk |
| Returns `null` / `undefined` | Skips to the next entry                |
| Throws an `HttpError`        | Rejects with that error's status       |

If every entry skips, the request gets a `401`. Its `WWW-Authenticate` header advertises the schemes the entries declare:

- `Basic` for `httpBasic()`.
- `Bearer` for `jwtHmac`, `jwtEcdsa`, `oidc`, and `vercelOidc`.
- `Bearer` for entries that declare none, such as a custom `AuthFn` or an empty array.

See [`withAuthChallenges`](#custom-verifiers) to declare a scheme on a custom `AuthFn`.

```ts
import { type AuthFn, localDev, vercelOidc } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
import { getSession } from "@/lib/auth";

function appSession(): AuthFn<Request> {
  return async (request) => {
    const session = await getSession(request);
    if (!session) return null; // skip; fall through to the next entry
    return {
      attributes: { providerId: session.providerId },
      authenticator: "app",
      principalId: session.userId,
      principalType: "user",
    };
  };
}

export default eveChannel({
  auth: [appSession(), vercelOidc(), localDev()],
});
```

Put your own providers ahead of the catch-all helpers, and `localDev()` last. A `vercelOidc()` before `localDev()` lets a local Vercel OIDC bearer resolve a real user instead of the stand-in `local-dev` caller. On non-Vercel hosts, omit `vercelOidc()` unless you want to accept Vercel-issued tokens.

To reject with a precise status instead of skipping, throw an `HttpError` or one of its subclasses:

```ts
import {
  ForbiddenError,
  HttpError,
  TooManyRequestsError,
  UnauthenticatedError,
} from "eve/channels/auth";

throw new UnauthenticatedError({
  code: "authentication_required",
  message: "Sign in to continue.",
}); // 401
throw new ForbiddenError({ message: "Not allowed on this workspace." }); // 403
throw new TooManyRequestsError({ retryAfter: 60 }); // 429 with retry-after: 60
throw new HttpError(402, { code: "payment_required", message: "Upgrade your plan." });
```

The response has `cache-control: no-store` and a `{ ok: false, code, error }` JSON body. Any other thrown error follows the normal channel failure path. When building a custom channel on `defineChannel`, call `routeAuth(request, auth)` from `eve/channels/auth` to reuse the same walk semantics.

## Verifier helpers

`eve/channels/auth` ships these helpers:

| Helper               | Use when                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `localDev()`         | Local development. Accepts requests only while the process is an `eve dev` or `vercel dev` server.                       |
| `vercelOidc()`       | The common Vercel deployment path. Verifies a Vercel OIDC bearer JWT.                                                    |
| `none()`             | You want to accept anonymous traffic explicitly (use as the final entry).                                                |
| `httpBasic(...)`     | Operator or service access via a shared username/password.                                                               |
| `jwtHmac(...)`       | You control a shared-secret JWT signer.                                                                                  |
| `jwtEcdsa(...)`      | You verify asymmetric JWTs minted by another system.                                                                     |
| `oidc(...)`          | You want eve to verify OIDC-issued tokens from an arbitrary issuer.                                                      |
| `oauthResource(...)` | Wrap an auth policy with OAuth protected-resource metadata (see [Interactive OAuth](../channels/mcp#interactive-oauth)). |

`httpBasic(credentials, { realm })` renders `realm` on the `WWW-Authenticate: Basic` challenge (e.g. `Basic realm="agent", charset="UTF-8"`) so browsers label their login prompt. Omit `realm` to use `"eve"`. Usernames and passwords are normalized to Unicode NFC before comparison. If either credential is unset or is not a string with non-whitespace content, `httpBasic()` rejects requests and logs an error once per authenticator. `password` may also be a function, such as `() => readEnv("CALLER_TOKEN")`, read on each request, so a channel file can be evaluated without the secret. A function that throws, rejects, or returns an empty value is treated as an unset password.

Exercise caution for agents that process non-public, sensitive, regulated, or production data unless you have implemented other access controls.

### `localDev()`

Accepts the request as a stand-in `local-dev` caller, but only on a local development server: `eve dev` (which sets `EVE_DEV=1`) or `vercel dev` (`VERCEL=1` and `VERCEL_ENV=development` together). No request header can change this. A production deployment (`eve start`, a Vercel deployment, or any container host) sets neither flag, so every request falls through to the next entry.

On a development server, `localDev()` refuses browser requests for another website. It refuses a request when its host or `Origin` is neither a loopback host nor one of this machine's addresses. A web page the developer opens can't call the local agent, even through DNS rebinding. A frontend on any loopback host and port, such as `http://localhost:3000` calling `http://127.0.0.1:2000`, still authenticates.

On `eve dev`, `localDev()` also refuses connections from another machine, so LAN callers of `eve dev --host 0.0.0.0`, or of the dev proxy of an eve framework integration, aren't accepted as `local-dev`. A tunnel or reverse proxy on the same machine, such as ngrok or a local nginx, connects locally, so its callers still get `local-dev`.

`localDev()` is safe to leave in the walk. Still put a real authenticator ahead of it so production traffic has something to match.

### `vercelOidc()`

Verifies a bearer JWT against the [Vercel OIDC issuer](https://vercel.com/docs/oidc). Tokens minted for the current `VERCEL_PROJECT_ID` are always accepted, so internal subagent and runtime callers authenticate with no configuration. To admit tokens from other Vercel projects, pass `subjects: [...]` (AWS IAM-style `*` wildcards).

Tokens carrying an `external_sub` authenticate as user callers. Their `project_id` must match `VERCEL_PROJECT_ID`, and their environment must match `VERCEL_TARGET_ENV` / `VERCEL_ENV`. If either variable is unset, these tokens fail. `external_sub` becomes the session subject, and the `name`, `picture`, and `email` claims appear in `ctx.session.auth.current.attributes`.

`vercelOidc()` only authenticates. To also permit [stubbed eval sessions](../evals/tool-stubs), use `eveVercelOidc` from `eve/channels/eve` with the same options. Its subject entries can grant [tool replacement permission](#tool-replacement-permission): `{ subject: vercelSubject({ teamSlug: "acme", projectName: "eval-runner" }), allowToolStubs: true }`. Plain subject strings, and tokens accepted only because they come from the current project, grant ordinary access only.

#### `subjects` patterns and `vercelSubject(...)`

Each `subjects` entry is matched against the token's `sub` claim, shaped `owner:<team>:project:<name>:environment:<env>`. A hand-written typo silently rejects every caller, and an over-broad `*` silently admits unrelated ones, so build the pattern with `vercelSubject(...)`. It rejects malformed input at construction time. Omit `environment` to match only `"production"`:

```ts
import { vercelOidc, vercelSubject } from "eve/channels/auth";

vercelOidc({
  subjects: [
    vercelSubject({ teamSlug: "partner", projectName: "data" }), // environment defaults to "production"
    vercelSubject({ teamSlug: "acme", projectName: "agent", environment: "*" }),
  ],
});
```

`teamSlug` and `projectName` are the human-readable slugs in `sub`, not the `team_…` / `prj_…` IDs, and can't contain `:` or `*`. `environment` is `"production" | "preview" | "development" | "*"`. Hand-write the subject string only to match across teams with a wildcard.

### `oidc()`

Verifies a bearer JWT against any OIDC issuer's discovery document. Pass `issuer` and `audiences`, plus optional `subjects` and `claims` matchers. `discoveryUrl` overrides the default `<issuer>/.well-known/openid-configuration`, and `clockSkewSeconds` (default 30) sets the tolerance for `exp` and `nbf`:

```ts title="agent/channels/eve.ts"
import { eveChannel } from "eve/channels/eve";
import { localDev, oidc } from "eve/channels/auth";

export default eveChannel({
  auth: [
    oidc({
      issuer: "https://auth.example.com",
      audiences: ["https://agent.example.com"],
    }),
    localDev(),
  ],
});
```

`oidc()` checks the signature, issuer, audience, `exp` when present, and configured `subjects` and `claims` matchers. Accepted tokens authenticate with `principalType: "service"` and `principalId` formatted as `<iss>:<sub>`. String and string-array claims other than `aud`, `exp`, `iat`, `iss`, `jti`, `nbf`, and `sub` are projected onto `ctx.session.auth.current.attributes`.

Because user-scoped `connect("...")` connections require `principalType: "user"`, use a custom `AuthFn` calling `verifyOidc()` when you need to map verified human callers to `principalType: "user"`.

### Custom verifiers

When no helper fits, write your own `AuthFn` (the array example above) or call the low-level verifiers directly.

A custom `AuthFn` declares no `WWW-Authenticate` scheme, so `routeAuth` falls back to `Bearer`. Wrap it with `withAuthChallenges(fn, challenges)` to declare the schemes it satisfies, so a mixed `auth` array produces an accurate 401:

```ts
import { withAuthChallenges, type AuthFn } from "eve/channels/auth";

const apiKeyAuth: AuthFn<Request> = withAuthChallenges(
  (request) => (isValidApiKey(request) ? apiKeySessionAuth : null),
  [{ scheme: "Bearer" }],
);
```

Each verifier is the pure function behind a helper and returns `{ ok: true, sessionAuth }` or `{ ok: false }`:

| Verifier                               | Behind         | Input                            |
| -------------------------------------- | -------------- | -------------------------------- |
| `verifyHttpBasic(header, credentials)` | `httpBasic()`  | raw `Authorization` header value |
| `verifyJwtHmac(token, config)`         | `jwtHmac()`    | bearer token (HMAC-signed JWT)   |
| `verifyJwtEcdsa(token, config)`        | `jwtEcdsa()`   | bearer token (ECDSA-signed JWT)  |
| `verifyOidc(token, config)`            | `oidc()`       | bearer token (OIDC, any issuer)  |
| `verifyVercelOidc(token, opts)`        | `vercelOidc()` | bearer token (Vercel OIDC)       |

Extract the token with `extractBearerToken(request.headers.get("authorization"))` before passing it to the JWT/OIDC verifiers. The configs (`VerifyJwtHmacConfig`, `VerifyJwtEcdsaConfig`, `VerifyOidcConfig`) take `issuer`, `audiences`, the signing material (`secret` / `publicKey` / `discoveryUrl`), and optional `subjects` / `claims` matchers.

```ts
import { extractBearerToken, verifyJwtHmac, type AuthFn } from "eve/channels/auth";

function hmacAuth(): AuthFn<Request> {
  return async (request) => {
    const token = extractBearerToken(request.headers.get("authorization"));
    const result = await verifyJwtHmac(token, {
      algorithm: "HS256",
      issuer: "https://auth.example.com",
      audiences: ["agent"],
      secret: process.env.JWT_SECRET!,
    });
    return result.ok ? result.sessionAuth : null;
  };
}
```

### Failure responses in custom `defineChannel` routes

A `defineChannel` route that runs its own checks instead of `routeAuth` can return a framework-shaped failure from `createUnauthorizedResponse(...)`. The `Response` has `cache-control: no-store`, a `{ ok: false, code, error }` JSON body, and one `www-authenticate` header per challenge:

```ts title="agent/channels/intake.ts"
import { defineChannel, POST } from "eve/channels";
import { createUnauthorizedResponse } from "eve/channels/auth";

export default defineChannel({
  routes: [
    POST("/message", async (req) => {
      if (!isAllowed(req)) {
        return createUnauthorizedResponse({
          status: 403, // defaults to 401; code defaults to "forbidden" / "unauthorized"
          message: "Not allowed on this workspace.",
          challenges: [{ scheme: "Bearer" }],
        });
      }
      // authenticated: handle the request
    }),
  ],
});
```

`UnauthenticatedError` (`401`) and `ForbiddenError` (`403`) build the same response; throw them from an `AuthFn` that `routeAuth` walks. Call `createUnauthorizedResponse` directly only when returning a `Response` from a hand-rolled route.

## Network policy

`eve/channels/auth` exports `createIpAllowList(...)` and `isIpAllowed(...)`. A request that fails the network policy is dropped before auth and runtime execution.

## Replace `placeholderAuth` before production

`eve init` scaffolds `agent/channels/eve.ts` with a `placeholderAuth()` guardrail:

```ts
import { eveChannel } from "eve/channels/eve";
import { localDev, placeholderAuth, vercelOidc } from "eve/channels/auth";

export default eveChannel({
  auth: [vercelOidc(), localDev(), placeholderAuth()],
});
```

In production, `placeholderAuth()` returns a structured `401`, so a generated web chat app can report that auth isn't configured. Replace it with your app's `AuthFn` or a shipped helper before browser callers reach production. Without an authored channel file, eve uses the same `[vercelOidc(), localDev(), placeholderAuth()]` policy, which also rejects production traffic.

You don't have to keep `vercelOidc()`. For a self-hosted app, an app-embedded frontend, or a non-Vercel identity system, use `httpBasic()`, `jwtHmac()`, `jwtEcdsa()`, generic `oidc()`, or a custom `AuthFn`. A custom `AuthFn` maps your verified user, session, or API key to a `SessionAuthContext`.

Keep secret values (`ROUTE_AUTH_BASIC_PASSWORD`, signing keys) in environment variables. Route-auth secrets are never written into build output. eve reads them from your channel file when the server starts.

[Forwarded Identity, Session Auth, Tool Replacement, and Connection Auth](./_parts/auth-and-route-protection/forwarded-identity-and-tool-auth.md "eve:include")
