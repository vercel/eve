---
"eve": patch
---

Defer sandbox preparation in `eve dev` until first use or prewarming so sessions that never open a sandbox don't install `just-bash`.

Thanks @mrm007 for reporting this in [#7575](https://github.com/vercel/eve/issues/7575) and @mrm8n for tracing the `withEve` case in [#7870](https://github.com/vercel/eve/issues/7870).
