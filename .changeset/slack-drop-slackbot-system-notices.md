---
"eve": patch
---

Drop Slackbot system notices from `USLACK` and `USLACKBOT` before Slack message hooks or built-in defaults run, preventing agents from starting turns in read-only Slackbot conversations.

Thanks @erwinkn for reporting this in #6290.
