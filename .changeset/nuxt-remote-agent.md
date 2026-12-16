---
"eve": minor
---

`eve/nuxt` adds a `remote` option to connect a Nuxt app to a separately deployed eve agent without a local `agent/` directory.

On Vercel, the module rewrites `/eve/v1/**` at the edge so streams do not keep a Nuxt function open.
