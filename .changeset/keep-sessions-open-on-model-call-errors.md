---
"eve": patch
---

Keep sessions open when a model call fails (including provider authentication, billing, or 4xx errors), failing only the turn so subsequent turns can recover once credentials or the provider recover.

Thanks @ycarmel and @zackleman for reporting this in #2320.
