---
"eve": patch
---

Reopen a running step's abort stream with backoff after a transport EOF or error so later cancellations still reach long-running tool calls and model streams.

Thanks @soria-clawd-bot for reporting this in #6707.
