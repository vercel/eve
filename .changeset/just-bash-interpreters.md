---
"eve": minor
---

`JustBashSandbox.environment()` now accepts `python: true` and `javascript: true` to enable just-bash's bundled `python3` and `js-exec` commands in template preparation and live sessions.

Thanks @arimxyer for the original implementation in #607 and the upstream fix in vercel-labs/just-bash#284, @komly for asking that preparation get the same interpreters, and @KingAmo for the diagnosis and workaround in #431.
