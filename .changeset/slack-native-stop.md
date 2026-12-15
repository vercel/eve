---
"eve": minor
---

Support Slack's native Stop button (`agent_session_stopped`) and Agent Session lifecycle status (`agents.sessions.setStatus`) across threads and DMs in `slackChannel()`, with a new `onStop` hook to authorize or reject stop clicks.

Thanks @mrud and @geoff-ux for reporting and testing this in #2885.
