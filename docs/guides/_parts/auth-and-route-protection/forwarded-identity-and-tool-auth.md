## Accepting forwarded identity from another deployment

A `defineRemoteAgent({ forwardPrincipal: true })` caller (see [Remote agents](/docs/guides/remote-agents#forwarding-the-caller-identity)) sends its end user's identity on create and follow-up requests as a `forwardedPrincipal` body field. eve rejects every forwarded identity with `403` until you name the forwarders you trust with `trustedForwarders` on `eveChannel`:

```ts title="agent/channels/eve.ts"
import { eveChannel } from "eve/channels/eve";
import { vercelOidc, vercelSubject } from "eve/channels/auth";

export default eveChannel({
  auth: [vercelOidc()],
  // Only the router deployment may forward eve delegation context.
  trustedForwarders: (forwarder) =>
    forwarder.subject === vercelSubject({ teamSlug: "acme", projectName: "router" }),
});
```

`trustedForwarders` lets the verified forwarder supply delegation context: the user's identity, the parent session chain, and, when it forwards an identity, trace-content limits. Match it precisely: `() => true` grants this authority to every caller that passes route auth, including preview deployments accepted by `vercelOidc()`. eve's default channel rejects forwarded identities and ignores the other context.

### Limiting what a forwarder may assert

A predicate that checks only the forwarder lets it claim any identity, such as a Slack user or app identity your tools trust. To limit a forwarder to its own users, check the claim in the predicate's second argument:

```ts title="agent/channels/eve.ts"
import { eveChannel } from "eve/channels/eve";
import { vercelOidc, vercelSubject } from "eve/channels/auth";
import type { SessionAuthContext } from "eve/context";

const router = vercelSubject({ teamSlug: "acme", projectName: "router" });

/** The router forwards only users signed in through its own identity provider. */
function isRouterUser(context: SessionAuthContext): boolean {
  return (
    context.authenticator === "router-sso" &&
    context.issuer === "router" &&
    context.principalType === "user"
  );
}

export default eveChannel({
  auth: [vercelOidc()],
  trustedForwarders: (forwarder, assertion) =>
    forwarder.subject === router &&
    assertion.principal !== undefined &&
    isRouterUser(assertion.principal.current) &&
    isRouterUser(assertion.principal.initiator),
});
```

`assertion.principal` holds the `current` and `initiator` contexts the forwarder claims, already stamped with `eve:forwarded-by`. `initiator` equals `current` when the sender omits it. The forwarder supplies attributes too, so check any attribute your tools trust.

`initiator` takes effect only when the session is created. On a follow-up request, the predicate still sees the claimed `initiator`, but the session keeps its original initiator. Checking `initiator` on a follow-up doesn't change that original value.

`assertion.principal` is absent when a request forwards the parent session chain without an identity. A predicate that requires `assertion.principal` accepts that forwarder's session chain only alongside an identity it accepts. The `ForwardedAssertion` and `TrustedForwarders` types are exported from `eve/channels/eve` for named predicates.

When the predicate accepts a create request, `ctx.session.auth.current` and `.initiator` carry the forwarded user as if they had called your deployment directly. On a follow-up request, only `auth.current` is replaced. User-scoped connections, local subagents, and further `forwardPrincipal` hops see the active turn's caller.

The receiver always overwrites the `eve:forwarded-by` attribute on accepted contexts, so a forwarder can't falsify it. A forwarded body without `trustedForwarders`, or one the predicate refuses, gets `403`; a malformed payload gets `400`. Only identity metadata reaches the receiver, never tokens or credentials.

A trusted parent session chain fills `ctx.session.parent` and keeps the same root session across every hop. eve ignores an untrusted chain. The root session's normal token cap still applies to an accepted chain.

A remote delegation request carries a callback body and a valid sampled `traceparent`. On such a request, an accepted `trustedForwarders` result can also admit an origin audience and input and output content limits from one W3C Baggage member. These values grant no authorization. The receiver's own trace policy also decides, using the origin audience. eve keeps only what both decisions allow, and later hops forward only that narrowed result. A malformed, partial, unsampled, or mixed-version value falls back to metadata-only tracing. The caller supplies the callback and headers, so trust rests only on the verified caller identity and `trustedForwarders`. See [Preserving trace content](/docs/guides/remote-agents#preserving-trace-content).

W3C `traceparent`, `tracestate`, and the forwarded conversation ID are correlation metadata. They don't require `trustedForwarders`, link sessions, or grant session access.

> ⚠️ Both deployments must support forwarding on follow-up requests before you resume persistent remote sessions. A receiver that supports forwarding only on create rejects a forwarded follow-up with HTTP 400. The sender doesn't fall back to sending as its own service. See [Forwarding the caller identity](/docs/guides/remote-agents#forwarding-the-caller-identity).

Subagent sessions persist by default but don't keep a caller's access between turns. Every accepted follow-up replaces `auth.current`, and clears it when an internal local message has no caller. Per-user connections use that caller, so a later caller can't use a prior caller's OAuth grant. A caller allowed to continue the session still sees its conversation history and artifacts. Your application decides who may use a session.

## What reaches `ctx.session.auth`

Inside runtime code, `ctx.session.auth` carries the channel's route-auth result as a caller snapshot:

- `auth.current`: the caller on the active inbound turn. A follow-up from a different caller replaces it for that turn.
- `auth.initiator`: the caller that started the session. It never changes.
- `auth.steeredBy`: the people other than the caller whose messages joined the running turn; present only while at least one exists. A session's own turn starts without it. A local subagent's turn starts with the list its parent turn had when it made the call or sent the message.

The caller stays the same for the whole turn; only its claims can change:

- A message from the turn's own caller joins the turn and updates `auth.current` with its claims. This includes a typed answer to a pending `ctx.ask()` or `ask_question`.
- By default, a message from anyone else waits for the turn to end and runs as its own turn. A channel can set `principal: "retain"` in its [`turnPolicy`](/docs/concepts/security-model#let-another-persons-message-join) so a signed-in person's message joins as input while retaining the turn's caller.
- Someone else can still answer a pending request with a button or structured response. The request then records them as its responder, and the turn keeps its `auth.current`.

`auth.current` is whatever `auth` the channel sent the message with. A route handler or channel hook can send with `auth: null`, such as `source.send(message, { auth: null })` or a Slack `onMessage` hook that returns `{ auth: null }`. On a new session, both values are then `null`; on a continuation, only `auth.current` is. Internal runtime paths, such as subagents, can also have no caller auth.

Use the caller on `auth.current` (or `auth.initiator`) to limit tools, choose [dynamic tools, skills, and other definitions](/docs/guides/dynamic-capabilities) per user, or enforce tenant boundaries.

By default route auth doesn't check who may use a session: any caller it admits can reach any session id it knows. To limit that, return [`sessionAccess`](#session-access) from the eve-channel authenticator. For other routes, implement the per-user, per-tenant, or per-session authorization your application requires.

## Tool replacement permission

Creating a [stubbed eval session](/docs/evals/tool-stubs) requires `allowToolStubs: true` in the verified route authentication result; request JSON can't grant it. With `eveVercelOidc`, put the grant on a `subjects` entry, as in the [tool stubs example](/docs/evals/tool-stubs#permit-tool-replacement). Any matching entry with the grant permits replacement, and other entries don't revoke it. Tokens accepted only because they come from the current project, and user callers, don't inherit project grants.

Custom authenticators return the same grant after verifying their caller. Type a standalone callback as `EveAuthFn` from `eve/channels/eve`. This channel permits stubs only in local development:

```ts
import { localDev } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

const authenticate = localDev();
export default eveChannel({
  auth: async (request) => {
    const caller = await authenticate(request);
    return caller ? { ...caller, allowToolStubs: true } : null;
  },
});
```

eve removes the grant from the caller identity before it forwards or saves that identity, or uses it for audience classification.

Later messages, approvals, controls, and result reads use normal channel authentication without rechecking the grant. Anyone your channel admits to an existing session can use its configured stubs, so apply the same session-access policy as for ordinary sessions.

## Session access

By default any caller your eve channel admits can reach any session whose id it knows. An eve-channel authenticator can decide per caller instead by returning `sessionAccess`, which applies to every `/eve/v1/session/:sessionId` route for that request. Like `allowToolStubs`, it applies only to the current request and is never persisted or forwarded.

- `"owner"` lets the caller reach only sessions its own identity created. Any other session answers `404 Session not found.`, the same as an unknown id.
- `"any"`, or omitting it, lets the caller reach every session id it knows.
- A function decides per session. Return `false` for the same `404`, or throw an `HttpError` such as `ForbiddenError` from `eve/channels/auth` to refuse with its response. Any other thrown error fails the request with `500`.

Because each authenticator returns its own policy, one channel can scope tenants to their own sessions while letting operators reach all of them:

```ts title="agent/channels/eve.ts"
import { eveChannel, type EveAuthFn } from "eve/channels/eve";

const authenticateTenant: EveAuthFn = async (request) => {
  const tenant = await verifyTenant(request);
  return tenant ? { ...tenant, sessionAccess: "owner" } : null;
};

const authenticateOperator: EveAuthFn = async (request) => {
  const operator = await verifyOperator(request);
  return operator ? { ...operator, sessionAccess: "any" } : null;
};

export default eveChannel({ auth: [authenticateOperator, authenticateTenant] });
```

A predicate receives the `sessionId`, an `isOwner()` function, the caller's `auth` identity, and the `request`. `isOwner()` checks whether the caller created the session. It runs only when you call it, and it runs once per request however often you call it. This policy lets the owner and collaborators through:

```ts
import type { EveAuthFn } from "eve/channels/eve";

const authenticateMember: EveAuthFn = async (request) => {
  const member = await verifyMember(request);
  if (!member) return null;
  const shared = await sharedSessionIds(member.principalId);
  return {
    ...member,
    sessionAccess: async ({ sessionId, isOwner }) => shared.has(sessionId) || (await isOwner()),
  };
};
```

eve removes `sessionAccess` from the caller identity before it saves or forwards that identity. A caller that a policy lets into a session you don't own is still its own principal: its messages don't join a turn that another principal is running, and they don't change that turn's `auth.initiator`. See [Overlapping messages](/docs/channels#overlapping-messages). Behind a [trusted forwarder](#accepting-forwarded-identity-from-another-deployment), `"owner"` compares the route caller, which is the forwarder. For the owner rules in full, see [Restrict session access](../channels/eve#restrict-session-access).

## Agent info access

`GET /eve/v1/info` returns authored instructions and server paths, so it serves only operators by default: `service` and `runtime` principals, plus callers `localDev()` admits when the channel's `auth` includes it. Other callers get `403` with code `info_forbidden`. An eve-channel authenticator can decide for its caller instead: `allowAgentInfo: true` grants access, and `false` denies it even to an operator. Like `allowToolStubs`, the flag applies only to the current request and is never persisted or forwarded.

```ts
import type { EveAuthFn } from "eve/channels/eve";

const authenticateStaff: EveAuthFn = async (request) => {
  const staff = await verifyStaffSession(request);
  return staff ? { ...staff, allowAgentInfo: true } : null;
};
```

## Tool and connection auth

Tool and connection auth signs your agent in to an external service that needs an interactive sign-in, like an OAuth MCP server. Connections declare `auth` on the connection definition. Tools resolve providers inline with `ctx.getToken(provider)` and call `ctx.requireAuth(provider)` only when a downstream service rejects a token. eve drives the sign-in, reuses the token within a step, and re-runs the call once the caller authorizes.

The user for user-scoped auth comes from route auth. `connect("...")` from `@vercel/connect/eve` defaults to `principalType: "user"`, so OAuth can start only when `ctx.session.auth.current.principalType === "user"`. An anonymous, local-dev, runtime, or service session fails fast with `reason: "principal_required"`, because no end-user identity exists to bind the grant to.

Use app-scoped auth when the external service should act as the agent itself:

```ts
auth: connect({ connector: "linear/myagent", principalType: "app" });
```

Use user-scoped auth when the external service should act as the signed-in person:

```ts
auth: connect("linear/myagent");
```

For user-scoped auth in a browser app, have the eve channel's route auth verify your app session and return a user identity:

```ts title="agent/channels/eve.ts"
import { eveChannel } from "eve/channels/eve";
import { localDev, type AuthFn } from "eve/channels/auth";
import { getSession } from "@/lib/auth";

function appSession(): AuthFn<Request> {
  return async (request) => {
    const session = await getSession(request);
    if (!session) return null;

    return {
      authenticator: "app",
      principalId: session.userId,
      principalType: "user",
      attributes: {
        email: session.email,
        teamId: session.teamId,
      },
    };
  };
}

export default eveChannel({
  auth: [appSession(), localDev()],
});
```

Keep `principalId` stable for the same person, and include an `issuer` when the app accepts users from multiple identity providers. eve keys user credentials by issuer and principal ID, so two identity providers can't share a grant.

Built-in platform channels that identify a human sender attach a user identity for that sender by default. These include Slack, Discord, Teams, Telegram, Twilio, Linear, and GitHub. A Slack mention, DM, or button click can authorize a user-scoped connection for that Slack user without a browser-session auth function.

### On a connection

Set `auth` on an MCP or OpenAPI connection when the external service supplies a family of remote tools. The [connections overview](/docs/connections) owns the shared `connect()` setup, static-token providers, app and user scope, approval prompt, and self-hosted OAuth flow.

### On a single tool

When one tool calls a service behind OAuth, keep the auth provider at the call site instead of adding a connection. Providers take the same shapes as connection `auth`: `connect("...")` for Vercel Connect-backed OAuth, a custom interactive definition, or a plain `{ getToken }` for static credentials.

```ts title="agent/tools/list_okta_groups.ts"
import { defineTool } from "eve/tools";
import { connect } from "@vercel/connect/eve";
import { z } from "zod";

const oktaAuth = connect("okta/myagent");

export default defineTool({
  description: "List the caller's Okta groups.",
  inputSchema: z.object({}),
  async execute(_input, ctx) {
    const { token } = await ctx.getToken(oktaAuth);
    const res = await fetch("https://api.okta-proxy.internal/groups", {
      headers: { authorization: `Bearer ${token}` },
    });
    return res.json();
  },
});
```

The same inline shape handles tools that need more than one credential:

```ts title="agent/tools/sync_ticket.ts"
import { connect } from "@vercel/connect/eve";
import { defineTool } from "eve/tools";
import { z } from "zod";

const githubAuth = connect("github/myagent");
const linearAuth = connect("linear/myagent");

export default defineTool({
  description: "Sync GitHub context into Linear.",
  inputSchema: z.object({ issueId: z.string() }),
  async execute({ issueId }, ctx) {
    const { token: githubToken } = await ctx.getToken(githubAuth);
    const { token: linearToken } = await ctx.getToken(linearAuth);

    const repo = await fetch("https://api.github.com/user/repos", {
      headers: { authorization: `Bearer ${githubToken}` },
    });
    if (repo.status === 401) ctx.requireAuth(githubAuth);

    return updateLinearIssue(issueId, linearToken, await repo.json());
  },
});
```

Configure OAuth targeting on the provider. For Vercel Connect, pass `tokenParams` to `connect(...)` for explicit OAuth scopes, resource indicators, or rich authorization requests:

```ts
const githubAuth = connect({
  connector: "github/myagent",
  tokenParams: {
    authorizationDetails: [
      {
        type: "github_app_installation",
        org: "acme",
        repositories: ["agent-runtime"],
      },
    ],
  },
});
```

The tool's `ctx` exposes provider-scoped auth accessors:

- `ctx.getToken(provider, options?)` resolves an inline provider such as `connect("github/myagent")`. It uses the same cache, callback, and sign-in flow as connection auth, keyed to this tool and that provider.
- `ctx.requireAuth(provider, options?)` evicts that provider's cached token and starts a fresh authorization challenge. Use it after a downstream `401` rejects a token from `ctx.getToken(provider)`.

Throw `ConnectionAuthorizationRequiredError` from an inline provider's `getToken` to start that provider's consent flow.

Vercel Connect providers usually supply their own display name for the authorization challenge. To override what users see, set `displayName`, for example `ctx.getToken(customAuth, { displayName: "Salesforce" })`.

Inline providers derive a stable auth key from Vercel Connect metadata when available. Give each custom provider without that metadata an explicit key, for example `ctx.getToken(auth, { authKey: "github" })`. `authKey` sets eve's cache and callback keys; it is not an OAuth scope.
