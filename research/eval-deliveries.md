---
issue: https://github.com/vercel/eve/pull/8215
status: proposal
last_updated: "2026-12-22"
---

# Eval deliveries through a channel route

## Problem

An eval can stub tools only in a session it creates over the eve channel. Some agent behavior exists
only in sessions that another channel starts: in a Slack thread, an agent may offer tools such as
posting to another channel. An eval can post a Slack event to the agent's Slack route with
`t.target.fetch`, but when the event starts a session, that session gets no stubs, and the eval
doesn't learn its ID.

## Proposal

One eval route runs a request through a channel route in the same process, with the eval's tool
stubs, and returns the sessions that the request started. It follows `t.target.dispatchSchedule()`,
which runs a schedule and returns the session IDs it created.

```ts
const { sessions } = await t.target.deliver({
  request: { path: "/eve/v1/slack", method: "POST", headers, body },
  stubs: [{ id: "post", tool: "post_message", outcome: { response: { ok: true } } }],
});

const turn = await t.target.attach(sessions[0].id).nextTurn();
```

1. `POST /eve/v1/eval/deliveries` takes `{ request, stubs }`. eve validates the stubs and their
   targets before it runs anything, as `POST /eve/v1/session` does.
2. eve runs the request through the agent's own handler for that path, so the channel's signature
   check, intake and hooks are the production ones. The eval supplies whatever the route needs to
   verify the request, such as a signature from a simulated workspace.
3. Every session that the request's work creates gets the stubs as `RunInput.toolStubs`, as the eve
   channel does today. The session stores them, so later turns and child sessions use them too. eve
   doesn't add stubs to a session that already exists.
4. eve waits for the request's `waitUntil` work, then returns `{ status, sessions }`: the route's
   status, and each session that the work reached as `{ id, created }`. `created: false` means the
   request continued an existing session, which runs without the delivery's stubs.
5. eve admits the eval caller to the sessions that the delivery created, so `t.target.attach()` can
   read them.
6. The route lives in the eval control plane of `research/eval-session-history.md` (Phase 2):
   dedicated eval auth, and `404` unconditionally when `VERCEL_ENV === "production"`.

Tool stubs don't cover the channel's own platform calls, such as posting the reply. The app answers
those, for example by pointing the channel's `api.apiBaseUrl` at a simulated workspace.

Telling a dropped event apart from a hook that failed is a separate gap: it applies to every eval
that sends a channel event, with or without stubs, and isn't part of this proposal.

## Questions

1. Should this route land with the Phase 2 eval control plane, or first on the existing stub grant
   (`allowToolStubs`) for non-production deployments?
2. Does running a channel route in-process and awaiting its `waitUntil` work fit every channel, or
   only those whose route handler eve owns?
