---
"eve": patch
---

Reject unknown event keys when loading authored hooks, channels, and Slack renderers instead of silently ignoring handlers that can never fire.

Thanks @coygeek for reporting this in #6125.
