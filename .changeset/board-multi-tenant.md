---
"@eve/board": minor
---

Serve many boards and agent identities from one deployment.

A new `multiTenant` option adds the wake route `<route>/:team/:board/wake` and takes three optional hooks: `accept` limits which (team, board) pairs it serves, `resolve` picks the sessions for each match instead of looking up a watch (each target names its profile, grants, session address, and extra auth attributes), and `session` turns a session's stored profile back into its current grants, so outbound posts, typing, approval cards, board tools, and held task claims act as that profile only, and its optional `outgoing` check refuses any post or reply the session writes, in tools and in the turn's own replies. A tenant session always acts in its own team and board; without `session`, it acts as the deployment's `profile` and `can`, and a session that stored another profile fails instead of posting as the wrong one. A session that `resolve` starts shows "Thinking..." under the composer for 8 seconds from the wake, before its turn begins. Requires `@vercel/board` 0.83.1.
