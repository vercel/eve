---
"eve": minor
---

`withEve` in `eve/vercel` now accepts an optional `service` option to attach Vercel service settings such as `bindings`, `functions`, `memory`, or `maxDuration` to generated eve services without declaring a conflicting `eve` key under `config.services`.

Pass a partial service object to apply settings to every generated agent service, or pass a callback receiving `{ name, serviceName }` (`EveVercelAgentServiceContext`) to customize workspace agents individually. `withEve` preserves ownership of `buildCommand`, `devCommand`, `entrypoint`, `framework`, `mount`, `outputDirectory`, `root`, `routePrefix`, and `routes`, rejecting attempts to set them at both type and runtime level.
