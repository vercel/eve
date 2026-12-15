---
"eve": minor
---

Support Slack's native Stop button (`agent_session_stopped`) and Agent Session lifecycle status (`agents.sessions.setStatus`) across threads and DMs in `slackChannel()`, with a new `onStop` hook to authorize or reject stop clicks.

By default, when `onStop` and `onEvent` are omitted, only the person who started the active turn can stop it; author `onStop` to allow teammates or custom roles to stop any turn.

Thanks @mrud and @geoff-ux for reporting and testing this in #2885.
