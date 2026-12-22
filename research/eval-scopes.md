---
issue: https://github.com/vercel/eve/pull/8215
status: proposal
last_updated: "2026-12-22"
---

# Tool stubs for sessions a channel webhook starts

## Problem

An eval can stub tools only in a session it creates over the eve channel. Some agent behavior exists
only in sessions that another channel starts: in a Slack thread, an agent may offer tools such as
posting to another channel. An eval can deliver a Slack event to the agent's Slack route, for
example through a simulated Slack workspace, but it can't stub tools in the session that the event
starts, and it can't tell whether the agent dropped the event or hasn't answered yet.

## Proposal

An eval scope: the eval opens a scope with its tool stubs and gets a token. Every session that a
request carrying the token starts or continues gets the scope's stubs. Once that work settles, the
scope reports which sessions the requests reached.

```ts
const scope = await t.scope({
  stubs: [{ id: "post", tool: "post_message", outcome: { response: { ok: true } } }],
});

// Any request to the agent that carries scope.headers, directly or forwarded by a simulator.
await t.target.fetch("/api/simulated-slack/send", { method: "POST", headers: scope.headers, body });

const { sessions } = await scope.settled(); // [] means the channel's hooks dropped the event
const turn = await t.target.attach(sessions[0]).turn();
```

1. `POST /eve/v1/eval/scopes` takes `{ stubs }` and returns a token. eve validates the stubs as it
   does for `POST /eve/v1/session`. Only callers with the stub grant may open a scope.
2. A channel route that receives a request with the scope header attaches the scope's stubs to every
   session that the request creates or continues, through `RunInput.toolStubs`, as the eve channel
   does today. A session keeps the stubs, so later turns and child sessions use them too.
3. `GET /eve/v1/eval/scopes/:token` waits until eve has finished the intake work for every request
   in the scope (the webhook's `waitUntil` work and the hooks), then returns the session IDs. An
   empty list means the hooks dropped every event.
4. A scope expires after a short time. Production refuses the scope header unless the deployment
   turns evals on, the same way as the rest of the eval control plane in
   `research/eval-session-history.md`.

The eval still sends real channel traffic through the real route, so the agent's intake, hooks and
channel state are the production ones. Whatever answers the platform's API (a simulator, a fixture
server) is the app's concern; eve's part is only the stubs and the settle signal.

## Questions

1. Does this fit the planned eval control plane (`/eve/v1/eval/*`), its auth and its kill switch?
2. Header token, or a field the channel adapter reads from the request? A header lets a simulator
   forward it without knowing about eve.
