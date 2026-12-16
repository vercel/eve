---
"@eve/board": minor
---

Add `create_channel` and `add_channel_users` tools to `@eve/board`, so an agent can make a board channel, optionally private, and give people, all users, or everyone permissions on it through a board grant.

A board 4xx refusal, such as `grant_lockout`, comes back with its status and code instead of throwing. Both tools act with the deployment's own board authority, so they refuse every caller until the host sets an `authorize` callback that checks the requester. The callback now also receives the `create_channel` and `add_channel_users` actions, with the session's caller.
