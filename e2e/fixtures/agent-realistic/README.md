# agent-realistic

A realistic support agent, for the eval benchmark's framework-overhead
metrics (`e2e/benchmark.json`: mock legs on the local, Postgres, and Vercel worlds). The other
benchmark fixtures exercise one mechanism each; this one puts a turn's usual parts together:

- dynamic model (`eve/models`), dynamic instructions (a session-scoped policy and per-turn
  recalled memory), a dynamic tool (`eve/tools`), a dynamic subagent (`eve`), and static + dynamic
  deferred skills (`SKILL.md` + `eve/skills`)
- three tool calls a turn, streamed with provider-like timing (`mockModel`'s `delay`): two inline
  tools and one over an MCP connection that mints a token (the agent's own MCP channel, over HTTP)
- deferred tool catalog discovery (`eve__search` + `eve__tool`)
- a durable workflow tool (`defineWorkflowTool` with `"use step"` and workflow sleep)
- HITL tool approval (`approval: always()`, pause → approve → resume)
- explicit session compaction (`/compact`) and a `defineHook` observer on `call.settled`/`turn.settled`
- a subagent the agent delegates to and waits for
- the session's sandbox (Vercel Sandbox on Vercel, just-bash elsewhere)

Each subsystem runs in its own focused eval (`support-conversation`, `delegation`, `sandbox`,
`dynamic-and-skills`, `tool-discovery`, `workflow-tool`, `approval`, `compaction`) against the same
deployment so regressions point directly to the subsystem that slowed down without adding extra
hosted deploys. Every external call is a fixed delay (`agent/lib/fixture.ts`), so what the
benchmark measures beyond the model and tools is eve's own overhead on each shape of turn.

```sh
EVE_E2E_MODEL=mock pnpm exec eve eval --verbose
```
