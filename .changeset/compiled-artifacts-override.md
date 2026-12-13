---
"eve": minor
---

Add `eve/internal/compiled-artifacts-override`, a hook that lets one deployment serve several compiled agents.

`resolve(request)` picks the compiled artifacts a request runs, and `materialize(source)` writes them back before a Workflow step resumes on an instance whose disk no longer has them, so the step no longer fails with `LoadCompiledManifestError`. Each runtime session calls `materialize` once per source, so it must restore files in place only when they are missing and may run again on a new instance.

`resolve` runs before channel authentication, for every channel request, CORS preflight and websocket upgrade, because the channels and their auth belong to the agent it picks. It must authenticate the request itself, or pick only agents that are safe to load for an anonymous caller, since a pick can trigger `materialize`. Return `undefined` to use the deployment's own agent. When `resolve`, `materialize` or loading the picked agent throws, the request fails with a structured 500 that carries an `errorId` and not the cause.
