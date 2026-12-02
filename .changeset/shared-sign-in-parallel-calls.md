---
"eve": patch
---

Share one sign-in token exchange across parallel tool calls waiting on the same sign-in and report its outcome from the call that completes it instead of list order, avoiding premature settlement and duplicate sign-in prompts.

Thanks @ruiconti for reporting this in #4976.
