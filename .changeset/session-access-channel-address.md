---
"eve": minor
---

Pass the channel address a session was started under to `sessionAccess` as `channelAddress`.

A session that a channel started from an address, such as a Slack thread or a board thread, now records that address. A custom `sessionAccess` rule can compare it with what the caller may read, so a leaked session ID admits no one. Sessions started before this change, and sessions started without an address, have no `channelAddress`.
