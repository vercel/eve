# agent-realistic

A support agent shaped like eve's internal agents, for the eval benchmark's framework-overhead
metrics (`e2e/benchmark.json`: mock legs on the local, Postgres, and Vercel worlds). The other
benchmark fixtures exercise one mechanism each; this one puts a turn's usual parts together:

- dynamic instructions: a system policy fetched once per session and recalled memory once per turn
- three tool calls a turn, streamed with provider-like timing (`mockModel`'s `delay`): two inline
  tools and one over an MCP connection that mints a token (the agent's own MCP channel, over HTTP)
- a subagent the agent delegates to and waits for
- the session's sandbox (Vercel Sandbox on Vercel, just-bash elsewhere)

Every external call is a fixed delay (`agent/lib/fixture.ts`), so what the benchmark measures
beyond the model and tools is eve's own overhead on this shape of turn.

```sh
EVE_E2E_MODEL=mock pnpm exec eve eval --verbose
```
